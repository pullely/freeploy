// DP-142: the scheduled status check — ServerManagerJob's dispatch (servers/monitoring.ts) and one server's check
// (servers/status-check.ts: ServerConnectionCheckJob, ServerCheckJob with GetContainersStatus, NotifyResourceStoppedJob)
// over the API fixture's database (PGlite, migrations at head) and a fake SSH executor that plays the server's
// containers. A crash is noticed, its status stored and its team told once — not at every check; a container that comes
// back is running again; a server that cannot be reached is unreachable after two failed checks, and its team gets
// Unreachable once and Reachable when it answers again; the channels' event toggles decide who gets what.
import { checkServerOnce, containersStatusChanges, parseServerContainers, runServerCheckJob, serverContainersScript, trackRestartCount, type ServerCheckDeps, type ServerCheckSteps, type ServerContainer } from "@deploy-core-worker/servers/status-check";
import { backoffCycleInterval, crc32, cycleIndex, dispatchServerChecks, serverCheckInstanceId, shouldSkipDueToBackoff } from "@deploy-core-worker/servers/monitoring";
import { deploymentNotification } from "@deploy-core-worker/deployments/job";
import type { DeploymentContext } from "@deploy-core-worker/deployments/engine";
import { freeployContext, notifyOrg, sqlNotificationStore, type NotificationRunner } from "@deploy-core-worker/handlers/notifications";
import { enabledChannels } from "@deploy-core-worker/notifications/delivery";
import type { Notification } from "@deploy-core-worker/notifications/notification";
import type { Env } from "@deploy-core-worker/env";
import type { ExecutorFetch } from "@deploy-core-worker/executor";
import { expectResourceStop, listServerMonitoredResources, resourceStopExpected, updateMonitoredResource, withOrg, type MonitoredResourceRow } from "@saas/db/deploy";
import type { SqlExecutor, TransactionalSqlExecutor } from "@saas/db/hyperdrive";
import { fixtureDatabase, ORG_UUID, TEST_KEK, type FixtureDatabase } from "./api-v1-database.js";

const ORG = ORG_UUID[1]!;
const OTHER_ORG = ORG_UUID[2]!;
const SERVER_UUID = "s1parityserveruuid000001";
const POSTGRES = "b1paritypostgres00000001";
const APP = "a1parityimageapp00000001";
const KEY = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
const env = { ENVIRONMENT: "test", DEPLOY_CONSOLE_URL: "https://stage.freeploy.io" } as Env;
const ctx = freeployContext(env);

// ── the fake server ─────────────────────────────────────────────────────────

interface FakeServer {
  /** Containers by name; none at all means the server has none. */
  containers: Map<string, ServerContainer>;
  /** The SSH connection fails. */
  down?: boolean;
  /** Docker does not answer. */
  noDocker?: boolean;
  batches: number;
}

const running = { Status: "running", Running: true, Health: { Status: "healthy" } };
const databaseContainer = (uuid: string, restartCount = 0): ServerContainer => ({ name: uuid, state: running, labels: { "coolify.managed": "true", "coolify.type": "database", "coolify.databaseUuid": uuid, "com.docker.compose.service": uuid }, restartCount });
const applicationContainer = (uuid: string, restartCount = 0): ServerContainer => ({
  name: `${uuid}-120000000000`,
  state: running,
  labels: { "coolify.managed": "true", "coolify.type": "application", "coolify.applicationUuid": uuid, "coolify.pullRequestId": "0", "com.docker.compose.service": uuid },
  restartCount,
});
const proxyContainer: ServerContainer = { name: "coolify-proxy", state: running, labels: { "coolify.proxy": "true" }, restartCount: 0 };

function fakeExecutor(server: FakeServer): ExecutorFetch {
  return async (path, init) => {
    expect(path).toBe("/exec");
    const script = (JSON.parse(init.body) as { commands: string[] }).commands.join("\n");
    expect(script).toBe(serverContainersScript());
    server.batches++;
    const events: unknown[] = [];
    if (server.down) events.push({ t: "error", code: 255, message: "ssh: connect to host 203.0.113.10 port 22: Connection timed out" });
    else {
      events.push({ t: "hostkey", key: KEY });
      const lines = server.noDocker
        ? ["docker_unavailable"]
        : [`server_containers=${server.containers.size}`, ...[...server.containers.values()].map((c) => JSON.stringify({ Name: `/${c.name}`, State: c.state, Labels: c.labels, RestartCount: c.restartCount }))];
      for (const line of lines) events.push({ t: "out", line });
      events.push({ t: "exit", code: 0 });
    }
    return new Response(events.map((e) => JSON.stringify(e)).join("\n") + "\n");
  };
}

// ── the check, over the fixture's database ──────────────────────────────────

const rows = async (db: TransactionalSqlExecutor, sql: string, params: unknown[] = [], org = ORG) => withOrg(db, org, async (tx: SqlExecutor) => (await tx.execute(sql, params)).rows as Array<Record<string, unknown>>);

/** Server 1 validated, every resource on it exited but the PostgreSQL database and the image application, which run. */
async function runningServer(db: TransactionalSqlExecutor) {
  await rows(db, "UPDATE deploy.server_settings SET is_reachable = true, is_usable = true, force_disabled = false WHERE server_id = 1");
  await rows(db, "UPDATE deploy.standalone_postgresqls SET status = 'running:healthy' WHERE uuid = $1", [POSTGRES]);
  await rows(db, "UPDATE deploy.applications SET status = CASE WHEN uuid = $1 THEN 'running:healthy' ELSE 'exited' END", [APP]);
  for (const t of ["standalone_redis", "standalone_mongodbs", "standalone_mysqls", "standalone_mariadbs", "standalone_keydbs", "standalone_dragonflies", "standalone_clickhouses", "service_applications", "service_databases", "application_previews"]) await rows(db, `UPDATE deploy.${t} SET status = 'exited'`);
  const server: FakeServer = { containers: new Map([[POSTGRES, databaseContainer(POSTGRES)], [APP, applicationContainer(APP)], ["coolify-proxy", proxyContainer]]), batches: 0 };
  return server;
}

function depsOf(db: TransactionalSqlExecutor, server: FakeServer, channels: string[] = ["discord"]) {
  const sent: Notification[] = [];
  const deps: ServerCheckDeps = {
    db: () => ({ ...db, dispose: async () => undefined }) as TransactionalSqlExecutor & { dispose(): Promise<void> },
    executorFetch: (uuid) => {
      expect(uuid).toBe(SERVER_UUID);
      return fakeExecutor(server);
    },
    secret: TEST_KEK,
    ctx,
    notify: async (_org, n) => void sent.push(n),
    enabledChannels: async () => channels as never,
  };
  return { deps, sent };
}

function stepsOf() {
  const names: string[] = [];
  const steps: ServerCheckSteps = {
    do: async (name, fn) => {
      names.push(name);
      return JSON.parse(JSON.stringify(await fn())) as string;
    },
    sleep: async (name, seconds) => void names.push(`sleep ${name} ${seconds}`),
  };
  return { steps, names };
}

const statusOf = async (db: TransactionalSqlExecutor, table: string, uuid: string) => (await rows(db, `SELECT status FROM deploy.${table} WHERE uuid = $1`, [uuid]))[0]?.status;
const PARAMS = { kind: "check" as const, orgId: ORG, serverId: "1" };

let fixture: FixtureDatabase;
beforeAll(async () => {
  fixture = await fixtureDatabase();
}, 120_000);
afterAll(async () => fixture?.pg.close());

describe("GetContainersStatus over the server's containers", () => {
  it("reads the batch's containers, and a server without Docker", () => {
    const out = ["server_containers=1", JSON.stringify({ Name: "/abc", State: running, Labels: { a: "b" }, RestartCount: 2 }), "not json"].join("\n");
    expect(parseServerContainers(out)).toEqual({ dockerAvailable: true, containers: [{ name: "abc", state: running, labels: { a: "b" }, restartCount: 2 }] });
    expect(parseServerContainers("docker_unavailable")).toEqual({ dockerAvailable: false });
    expect(serverContainersScript()).toContain("docker inspect --format");
  });

  it("RestartCountTracker: the count only when it went up", () => {
    expect(trackRestartCount(0, 0)).toBeNull();
    expect(trackRestartCount(2, 1)).toBeNull();
    expect(trackRestartCount(1, 3)).toEqual({ restart_count: 3, last_restart_at: "now", last_restart_type: "crash" });
  });

  it("an up resource without its container is exited and stopped; nothing changes when the server has no container at all", async () => {
    await fixture.inCase(async (db) => {
      await runningServer(db);
      const resources = await withOrg(db, ORG, (tx) => listServerMonitoredResources(tx, 1));
      expect(resources.map((r) => r.kind).sort()).toEqual(["application", "application", ...Array(8).fill("database"), "preview", "preview", "preview", "service_application", "service_database"]);
      const postgres = resources.find((r) => r.uuid === POSTGRES)!;
      const changes = containersStatusChanges([proxyContainer, applicationContainer(APP, 2)], resources);
      expect(changes.stopped.map((r) => r.uuid)).toEqual([POSTGRES]);
      expect(changes.updates.find((u) => u.resource === postgres)!.changes).toEqual({ status: "exited", restart_count: 0, last_restart_at: null });
      const app = changes.updates.find((u) => u.resource.uuid === APP)!;
      expect(app.changes).toEqual({ container_present: true, restart_count: 2, last_restart_at: "now", last_restart_type: "crash", seen: true });
      expect(containersStatusChanges([], resources)).toEqual({ updates: [], stopped: [], restartLimited: [] });
    });
  });

  it("a service part's containers, matched by their service and sub uuid, and the part stopped when they are gone", async () => {
    await fixture.inCase(async (db) => {
      await runningServer(db);
      const resources = await withOrg(db, ORG, (tx) => listServerMonitoredResources(tx, 1));
      const part = resources.find((r) => r.kind === "service_application")!;
      const running = (r: MonitoredResourceRow): MonitoredResourceRow => (r === part ? { ...r, status: "running:healthy" } : r);
      const container: ServerContainer = {
        name: `${part.name}-${part.service_uuid}`,
        state: { Status: "running", Health: { Status: "unhealthy" } },
        labels: { "coolify.managed": "true", "coolify.type": "service", "coolify.serviceUuid": part.service_uuid, "coolify.service.subType": "application", "coolify.service.subUuid": part.uuid, "com.docker.compose.service": part.name },
        restartCount: 1,
      };
      const seen = containersStatusChanges([container], resources.map(running));
      expect(seen.updates.find((u) => u.resource.uuid === part.uuid)!.changes).toEqual({ status: "running:unhealthy", restart_count: 1, last_restart_at: "now", last_restart_type: "crash" });
      const gone = containersStatusChanges([proxyContainer], resources.map(running));
      expect(gone.stopped.map((r) => r.uuid)).toEqual([APP, POSTGRES, part.uuid]);
      expect(gone.updates.find((u) => u.resource.uuid === part.uuid)!.changes).toEqual({ status: "exited", restart_count: 0, restart_limit_reached: false, last_restart_at: null, last_restart_type: null });
    });
  });
});

describe("a preview's status (DP-143)", () => {
  it("is its pull request's container's; exited without one; never a stopped notification", async () => {
    await fixture.inCase(async (db) => {
      await runningServer(db);
      const resources = await withOrg(db, ORG, (tx) => listServerMonitoredResources(tx, 1));
      const previews = resources.filter((r) => r.kind === "preview");
      expect(previews.length).toBe(3);
      const preview = previews[0]!;
      const owner = resources.find((r) => r.kind === "application" && r.id === preview.application_id)!;
      const container: ServerContainer = {
        name: `${owner.uuid}-pr-${preview.pull_request_id}`,
        state: { Status: "running", Health: { Status: "starting" } },
        labels: { "coolify.managed": "true", "coolify.type": "application", "coolify.applicationUuid": owner.uuid, "coolify.pullRequestId": String(preview.pull_request_id) },
        restartCount: 0,
      };
      const seen = containersStatusChanges([proxyContainer, applicationContainer(APP), container], resources);
      expect(seen.updates.find((u) => u.resource === preview)!.changes).toEqual({ status: "running:starting" });
      // The same status again: only seen.
      const again = containersStatusChanges([proxyContainer, container], resources.map((r) => (r === preview ? { ...r, status: "running:starting" } : r)));
      expect(again.updates.find((u) => u.resource.id === preview.id && u.resource.kind === "preview")!.changes).toEqual({ seen: true });
      // Gone: exited, and no notification is asked for.
      const gone = containersStatusChanges([proxyContainer], resources.map((r) => (r.kind === "preview" ? { ...r, status: "running:healthy" } : r)));
      expect(gone.updates.filter((u) => u.resource.kind === "preview").map((u) => u.changes)).toEqual([{ status: "exited" }, { status: "exited" }, { status: "exited" }]);
      expect(gone.stopped.some((r) => r.kind === "preview")).toBe(false);
      // A preview row takes the update.
      expect(await withOrg(db, ORG, (tx) => updateMonitoredResource(tx, "preview", "application_previews", preview.id, { status: "running:healthy", seen: true }))).toBe(true);
    });
  });
});

describe("a server's scheduled check (runServerCheckJob)", () => {
  it("a crash: the status is exited, and the team is told once after the confirmation — not at the next check", async () => {
    await fixture.inCase(async (db) => {
      const server = await runningServer(db);
      const { deps, sent } = depsOf(db, server);
      // All up: nothing to tell.
      const quiet = stepsOf();
      expect(await runServerCheckJob(quiet.steps, deps, PARAMS)).toEqual({ reachable: true, updated: 0, stopped: [], notified: [] });
      expect(quiet.names).toEqual(["check"]);

      // docker kill: the database's container is gone.
      server.containers.delete(POSTGRES);
      const s = stepsOf();
      const result = await runServerCheckJob(s.steps, deps, PARAMS);
      expect(s.names).toEqual(["check", "sleep confirmation delay 120", "confirm stopped"]);
      expect(result.stopped).toEqual([{ kind: "database", id: expect.any(String) }]);
      expect(result.notified).toEqual([`StatusChanged:${POSTGRES}`]);
      expect(await statusOf(db, "standalone_postgresqls", POSTGRES)).toBe("exited");
      expect(sent).toHaveLength(1);
      expect(sent[0]!.kind).toBe("StatusChanged");
      expect(sent[0]!.toDiscord().description).toContain("parity-postgres has stopped.");
      expect(sent[0]!.toWebhook()).toMatchObject({ event: "status_changed", status: "exited", resource_uuid: POSTGRES, url: expect.stringContaining(`/database/${POSTGRES}`) as string });

      // The next checks see it exited already: no second notification.
      for (let n = 0; n < 3; n++) await runServerCheckJob(stepsOf().steps, deps, PARAMS);
      expect(sent).toHaveLength(1);

      // It comes back: running again, nothing sent.
      server.containers.set(POSTGRES, databaseContainer(POSTGRES));
      expect((await runServerCheckJob(stepsOf().steps, deps, PARAMS)).updated).toBe(1);
      expect(await statusOf(db, "standalone_postgresqls", POSTGRES)).toBe("running:healthy");
      expect(sent).toHaveLength(1);

      // A second crash within 15 minutes is throttled (StatusChanged::throttleIntervalMinutes()).
      server.containers.delete(POSTGRES);
      await runServerCheckJob(stepsOf().steps, deps, PARAMS);
      expect(await statusOf(db, "standalone_postgresqls", POSTGRES)).toBe("exited");
      expect(sent).toHaveLength(1);
      await rows(db, "UPDATE deploy.notification_throttles SET sent_at = now() - interval '20 minutes'");
      server.containers.set(POSTGRES, databaseContainer(POSTGRES));
      await runServerCheckJob(stepsOf().steps, deps, PARAMS);
      server.containers.delete(POSTGRES);
      await runServerCheckJob(stepsOf().steps, deps, PARAMS);
      expect(sent).toHaveLength(2);
    });
  });

  it("a container that is back before the confirmation (a restart) sends nothing, and the status is running again", async () => {
    await fixture.inCase(async (db) => {
      const server = await runningServer(db);
      const { deps, sent } = depsOf(db, server);
      server.containers.delete(APP);
      const steps: ServerCheckSteps = {
        do: async (_name, fn) => fn(),
        // The application's container is recreated during the delay.
        sleep: async () => void server.containers.set(APP, applicationContainer(APP)),
      };
      const result = await runServerCheckJob(steps, deps, PARAMS);
      expect(result.stopped).toHaveLength(1);
      expect(result.notified).toEqual([]);
      expect(sent).toEqual([]);
      expect(await statusOf(db, "applications", APP)).toBe("running:healthy");
    });
  });

  it("an application with a deployment in progress is not reported stopped", async () => {
    await fixture.inCase(async (db) => {
      const server = await runningServer(db);
      const { deps, sent } = depsOf(db, server);
      await rows(db, "INSERT INTO deploy.application_deployment_queues (id, application_id, deployment_uuid, status, org_id, server_id) SELECT (SELECT COALESCE(max(id), 0) + 1 FROM deploy.application_deployment_queues), id::text, 'dpl-monitoring', 'in_progress', org_id, 1 FROM deploy.applications WHERE uuid = $1", [APP]);
      server.containers.delete(APP);
      const result = await runServerCheckJob(stepsOf().steps, deps, PARAMS);
      expect(result.stopped).toHaveLength(1);
      expect(sent).toEqual([]);
    });
  });

  it("DP-202: a stop Freeploy started (expectStop) is not reported, at the check or at its confirmation; an expired one is", async () => {
    await fixture.inCase(async (db) => {
      const server = await runningServer(db);
      const { deps, sent } = depsOf(db, server);
      const [pg] = await rows(db, "SELECT id FROM deploy.standalone_postgresqls WHERE uuid = $1", [POSTGRES]);
      const [app] = await rows(db, "SELECT id FROM deploy.applications WHERE uuid = $1", [APP]);
      // StopDatabase: expectStop($database) — 30 seconds plus EXPECTED_STOP_SECONDS.
      await withOrg(db, ORG, (tx) => expectResourceStop(tx, { type: "App\\Models\\StandalonePostgresql", id: pg!.id as string }));
      const [row] = await rows(db, "SELECT round(extract(epoch FROM expires_at - now())) AS seconds FROM deploy.resource_stop_expectations");
      expect(Number(row!.seconds)).toBeGreaterThan(320);
      expect(Number(row!.seconds)).toBeLessThanOrEqual(330);
      server.containers.delete(POSTGRES);
      const s = stepsOf();
      const result = await runServerCheckJob(s.steps, deps, PARAMS);
      // dispatchForStopped(): rejected, so no confirmation is queued at all.
      expect(s.names).toEqual(["check"]);
      expect(result.stopped).toEqual([]);
      expect(await statusOf(db, "standalone_postgresqls", POSTGRES)).toBe("exited");
      // handle(): a stop expected after the check (StopApplication during the confirmation delay) is not reported either.
      server.containers.delete(APP);
      const steps: ServerCheckSteps = {
        do: async (_name, fn) => fn(),
        sleep: async () => void (await withOrg(db, ORG, (tx) => expectResourceStop(tx, { type: "App\\Models\\Application", id: app!.id as string }, 10))),
      };
      const second = await runServerCheckJob(steps, deps, PARAMS);
      expect(second.stopped).toEqual([{ kind: "application", id: expect.any(String) }]);
      expect(second.notified).toEqual([]);
      expect(sent).toEqual([]);
      // Expired: a crash after it is reported.
      await rows(db, "UPDATE deploy.resource_stop_expectations SET expires_at = now() - interval '1 second'");
      expect(await withOrg(db, ORG, (tx) => resourceStopExpected(tx, { type: "App\\Models\\Application", id: app!.id as string }))).toBe(false);
      server.containers.set(POSTGRES, databaseContainer(POSTGRES));
      await runServerCheckJob(stepsOf().steps, deps, PARAMS);
      server.containers.delete(POSTGRES);
      expect((await runServerCheckJob(stepsOf().steps, deps, PARAMS)).notified).toEqual([`StatusChanged:${POSTGRES}`]);
    });
  });

  it("an unreachable server: after two failed checks it is not functional, its resources exited, and Unreachable is sent once; Reachable when it answers", async () => {
    await fixture.inCase(async (db) => {
      const server = await runningServer(db);
      const { deps, sent } = depsOf(db, server);
      server.down = true;
      expect(await checkServerOnce(deps, PARAMS)).toMatchObject({ reachable: false, notified: [] });
      expect(await rows(db, "SELECT s.unreachable_count, st.is_reachable FROM deploy.servers s JOIN deploy.server_settings st ON st.server_id = s.id WHERE s.id = 1")).toEqual([{ unreachable_count: 1, is_reachable: true }]);
      expect(await checkServerOnce(deps, PARAMS)).toMatchObject({ reachable: false, notified: ["Unreachable"] });
      expect(await rows(db, "SELECT s.unreachable_count, st.is_reachable, st.is_usable FROM deploy.servers s JOIN deploy.server_settings st ON st.server_id = s.id WHERE s.id = 1")).toEqual([{ unreachable_count: 2, is_reachable: false, is_usable: false }]);
      expect(await statusOf(db, "standalone_postgresqls", POSTGRES)).toBe("exited");
      expect(await statusOf(db, "applications", APP)).toBe("exited");
      await checkServerOnce(deps, PARAMS);
      expect(sent.map((n) => n.kind)).toEqual(["Unreachable"]);
      expect(sent[0]!.event).toBe("server_unreachable");

      server.down = false;
      expect(await checkServerOnce(deps, PARAMS)).toMatchObject({ reachable: true, notified: ["Reachable"] });
      expect(await rows(db, "SELECT s.unreachable_count, st.is_reachable, st.is_usable FROM deploy.servers s JOIN deploy.server_settings st ON st.server_id = s.id WHERE s.id = 1")).toEqual([{ unreachable_count: 0, is_reachable: true, is_usable: true }]);
      expect(await statusOf(db, "standalone_postgresqls", POSTGRES)).toBe("running:healthy");
      await checkServerOnce(deps, PARAMS);
      expect(sent.map((n) => n.kind)).toEqual(["Unreachable", "Reachable"]);
    });
  });

  it("no channel for server_unreachable: nothing is claimed, so no Reachable either; a server without Docker is reachable but not usable", async () => {
    await fixture.inCase(async (db) => {
      const server = await runningServer(db);
      const { deps, sent } = depsOf(db, server, []);
      server.down = true;
      await checkServerOnce(deps, PARAMS);
      await checkServerOnce(deps, PARAMS);
      server.down = false;
      await checkServerOnce(deps, PARAMS);
      expect(sent).toEqual([]);
      server.noDocker = true;
      expect(await checkServerOnce(deps, PARAMS)).toMatchObject({ reachable: true, updated: 0 });
      expect(await rows(db, "SELECT is_reachable, is_usable FROM deploy.server_settings WHERE server_id = 1")).toEqual([{ is_reachable: true, is_usable: false }]);
    });
  });

  it("an executor that fails on Freeploy's side changes nothing; another org's check reads nothing of this server", async () => {
    await fixture.inCase(async (db) => {
      const server = await runningServer(db);
      const { deps } = depsOf(db, server);
      const broken = { ...deps, executorFetch: () => (async () => new Response("", { status: 500 })) as ExecutorFetch };
      expect(await checkServerOnce(broken, PARAMS)).toEqual({ reachable: null, updated: 0, stopped: [], notified: [] });
      expect(await rows(db, "SELECT unreachable_count FROM deploy.servers WHERE id = 1")).toEqual([{ unreachable_count: 0 }]);
      expect(await checkServerOnce(deps, { orgId: OTHER_ORG, serverId: "1" })).toEqual({ reachable: null, updated: 0, stopped: [], notified: [] });
      expect(server.batches).toBe(0);
    });
  });
});

describe("the TCP proxy of a public database (DP-208)", () => {
  it("asks for the proxy of a public database that has none, then for nothing once it runs; a private one's proxy is stopped", async () => {
    await fixture.inCase(async (db) => {
      const server = await runningServer(db);
      const asked: Array<{ job: string; uuid: string; refresh: boolean }> = [];
      const { deps } = depsOf(db, server);
      deps.databaseProxy = async (_org, action) => void asked.push(action);
      await rows(db, "UPDATE deploy.standalone_postgresqls SET is_public = true, public_port = 5433 WHERE uuid = $1", [POSTGRES]);
      await checkServerOnce(deps, PARAMS);
      expect(asked).toEqual([{ job: "proxy-start", uuid: POSTGRES, refresh: false }]);
      // Its proxy runs, with this configuration's version: nothing more; with an older one, a refresh.
      server.containers.set(`${POSTGRES}-proxy`, { name: `${POSTGRES}-proxy`, state: running, labels: { "coolify.databaseProxyConfigVersion": "2" }, restartCount: 0 });
      await checkServerOnce(deps, PARAMS);
      expect(asked).toHaveLength(1);
      server.containers.set(`${POSTGRES}-proxy`, { name: `${POSTGRES}-proxy`, state: running, labels: {}, restartCount: 0 });
      await checkServerOnce(deps, PARAMS);
      expect(asked[1]).toEqual({ job: "proxy-start", uuid: POSTGRES, refresh: true });
      // Made private: its proxy goes.
      await rows(db, "UPDATE deploy.standalone_postgresqls SET is_public = false WHERE uuid = $1", [POSTGRES]);
      await checkServerOnce(deps, PARAMS);
      expect(asked[2]).toEqual({ job: "proxy-stop", uuid: POSTGRES, refresh: false });
    });
  });
});

describe("the notifications go through notifyOrg and respect each channel's event toggles", () => {
  it("StatusChanged reaches Discord when status_change is on, and nothing when it is off", async () => {
    await fixture.inCase(async (db) => {
      const server = await runningServer(db);
      const runner: NotificationRunner = (_e, orgId, fn) => withOrg(db, orgId, (tx) => fn(sqlNotificationStore(tx, orgId, TEST_KEK)));
      const requests: Array<{ url: string; body: string }> = [];
      const fetcher = async (url: string, init: { body: string }) => (requests.push({ url, body: init.body }), new Response(null, { status: 204 }));
      const deps: ServerCheckDeps = {
        ...depsOf(db, server).deps,
        notify: async (orgId, n) => void (await notifyOrg(env, orgId, n, runner, fetcher, async () => undefined)),
        enabledChannels: async (orgId, event) => enabledChannels(await runner(env, orgId, async ({ store }) => ({ discord: await store.load("discord") }) as never), event),
      };
      await runner(env, ORG, ({ store }) => store.save("discord", { discord_enabled: true, discord_webhook_url: "https://discord.com/api/webhooks/1/token", status_change_discord_notifications: false }));
      server.containers.delete(POSTGRES);
      await runServerCheckJob(stepsOf().steps, deps, PARAMS);
      expect(requests).toEqual([]);

      await rows(db, "UPDATE deploy.standalone_postgresqls SET status = 'running:healthy' WHERE uuid = $1", [POSTGRES]);
      await rows(db, "DELETE FROM deploy.notification_throttles");
      await runner(env, ORG, ({ store }) => store.save("discord", { status_change_discord_notifications: true }));
      await runServerCheckJob(stepsOf().steps, deps, PARAMS);
      expect(requests.map((r) => r.url)).toEqual(["https://discord.com/api/webhooks/1/token"]);
      expect(requests[0]!.body).toContain("Resource stopped");
      expect(requests[0]!.body).toContain("has stopped.");
    });
  });

  it("DeploymentSuccess and DeploymentFailed of a deployment", () => {
    const c = {
      deployment: { deployment_uuid: "dpl1", pull_request_id: 0 },
      application: { uuid: APP, name: "shop", fqdn: "https://shop.example.com", git_branch: "main", environment_uuid: "env1", environment_name: "production", project_uuid: "prj1", project_name: "Shop" },
    } as unknown as DeploymentContext;
    expect(deploymentNotification(c, "DeploymentSuccess")).toEqual({
      class: "DeploymentSuccess",
      input: {
        application: { uuid: APP, name: "shop", fqdn: "https://shop.example.com", git_branch: "main", git_repository: null, source_html_url: null, environment: { uuid: "env1", name: "production", project: { uuid: "prj1", name: "Shop" } } },
        deployment_uuid: "dpl1",
        preview: null,
        // DP-152: the commit details of the email.
        deployment: { commit: null, commit_message: null },
      },
    });
    const preview = { ...c, deployment: { deployment_uuid: "dpl2", pull_request_id: 7 } } as unknown as DeploymentContext;
    expect(deploymentNotification(preview, "DeploymentFailed").input).toMatchObject({ preview: { pull_request_id: 7, fqdn: null } });
  });
});

describe("ServerManagerJob's dispatch", () => {
  const servers = (count: number, unreachable = 0) => Array.from({ length: count }, (_, i) => ({ id: String(i + 1), uuid: `srv${i + 1}`, org_id: i % 2 ? ORG : OTHER_ORG, unreachable_count: unreachable }));

  it("starts one check per server, in that server's org, at most 10 at a time; a cycle's second cron starts none", async () => {
    let active = 0;
    let peak = 0;
    const ids = new Set<string>();
    const created: Array<{ id: string; params: unknown }> = [];
    const create = async (o: { id: string; params: unknown }) => {
      active++;
      peak = Math.max(peak, active);
      await new Promise((r) => setTimeout(r, 1));
      active--;
      if (ids.has(o.id)) throw new Error("instance exists");
      ids.add(o.id);
      created.push(o);
    };
    const time = new Date("2026-12-01T10:04:30Z");
    expect(await dispatchServerChecks({ servers: async () => servers(25), create }, time)).toEqual({ dispatched: 25, skipped: 0, failed: 0 });
    expect(peak).toBeLessThanOrEqual(10);
    expect(created[0]).toEqual({ id: serverCheckInstanceId("srv1", time), params: { kind: "check", orgId: OTHER_ORG, serverId: "1" } });
    expect(created[1]!.params).toEqual({ kind: "check", orgId: ORG, serverId: "2" });
    expect(await dispatchServerChecks({ servers: async () => servers(25), create }, new Date("2026-12-01T10:05:10Z"))).toEqual({ dispatched: 0, skipped: 0, failed: 25 });
    expect(serverCheckInstanceId("srv1", new Date("2026-12-01T10:06:00Z"))).not.toBe(serverCheckInstanceId("srv1", time));
  });

  it("checks a server that keeps failing less often (getBackoffCycleInterval)", () => {
    expect([0, 2, 3, 5, 6, 11, 12, 40].map(backoffCycleInterval)).toEqual([1, 1, 3, 3, 6, 6, 12, 12]);
    // PHP's crc32('1')
    expect(crc32("1")).toBe(2212294583);
    expect(shouldSkipDueToBackoff("1", 1, 0)).toBe(false);
    const due = Array.from({ length: 12 }, (_, cycle) => !shouldSkipDueToBackoff("7", 4, cycle)).filter(Boolean);
    expect(due).toHaveLength(4);
    expect(cycleIndex(new Date("2026-12-01T10:05:00Z"))).toBe(2);
  });
});
