// DP-134: stopping, restarting and deleting an application that runs, and its status from its containers — through the
// API (POST /applications/{uuid}/stop, /restart, DELETE /applications/{uuid}) and the console (the Heading's Stop and
// status check, the Danger Zone's delete); the stop and the delete queued as instances of the deployment Workflow
// (DEPLOYMENT_WORKFLOW) and their steps (runApplicationJob) run over a fake SSH executor that plays a server with the
// application's containers. Without the bindings (prod) every one of them keeps its 501 (applications.test.ts,
// api-v1-resources.test.ts).
import { handleApiV1, type ApiV1Runners } from "@deploy-core-worker/api-v1/handler";
import { handleApplications, type ApplicationRunner } from "@deploy-core-worker/handlers/applications";
import { applicationResourcesContext, handleApplicationResources } from "@deploy-core-worker/handlers/application-resources";
import { checkApplicationStatus, runApplicationJob, STOP_QUEUED_MESSAGE, type ApplicationJobParams } from "@deploy-core-worker/deployments/application-jobs";
import type { DeploymentSteps, DeploymentWorkflowParams } from "@deploy-core-worker/deployments/job";
import { currentApplicationContainers, stopApplication, type StopTarget } from "@deploy-core-worker/applications/stop";
import type { Env } from "@deploy-core-worker/env";
import type { ExecutorFetch } from "@deploy-core-worker/executor";
import { apiRows, findApplicationByUuid, withOrg } from "@saas/db/deploy";
import type { SqlExecutor, TransactionalSqlExecutor } from "@saas/db/hyperdrive";
import { API_V1_HEADERS } from "@saas/contracts/coolify-api";
import { fixtureDatabase, ORG_UUID, TEST_KEK, type FixtureDatabase } from "./api-v1-database.js";

const ORG = ORG_UUID[1]!;
const ORG_PUBLIC = "org_" + "0".repeat(31) + "a";
const PROJECT = "p1alphaprojectuuid000001";
const SERVER = "s1parityserveruuid000001";
const KEY_A = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
const actor = { subjectId: `usr_${"1".padStart(32, "0")}`, subjectType: "user" };

// ── the fake server ─────────────────────────────────────────────────────────

interface FakeContainer {
  id: string;
  name: string;
  pullRequestId: number;
  state: "running" | "exited";
}

interface FakeServer {
  scripts: string[];
  containers: FakeContainer[];
  /** A command that fails: a substring of the script, and what it prints on stderr. */
  failing?: { match: string; err: string };
}

function answerOf(server: FakeServer, script: string): { out?: string; err?: string; exit?: number } {
  if (server.failing && script.includes(server.failing.match)) return { err: server.failing.err, exit: 1 };
  // containersOwnedBy(): the three `docker ps` of dockerPsByOwnerCommands() find the same containers.
  if (script.startsWith("docker ps -a --filter 'label=coolify.applicationUuid=")) {
    const lines = server.containers.map((c) => JSON.stringify({ ID: c.id, Names: c.name, State: c.state, Labels: `coolify.managed=true,coolify.pullRequestId=${c.pullRequestId}` }));
    return { out: [...lines, ...lines].join("\n") };
  }
  // DP-137: GetContainersStatus — the application's containers by owner, inspected, after the server's count.
  const owned = /^container_ids=\$\(\{ docker ps -a --filter 'label=coolify\.applicationUuid=([^']+)'/.exec(script);
  if (owned) {
    const inspected = server.containers.map((c) =>
      JSON.stringify({
        Name: `/${c.name}`,
        State: { Status: c.state, Running: c.state === "running", Health: { Status: "healthy" } },
        Labels: { "coolify.managed": "true", "coolify.applicationUuid": owned[1], "coolify.pullRequestId": String(c.pullRequestId), "com.docker.compose.service": c.pullRequestId === 0 ? owned[1] : `${owned[1]}-pr-${c.pullRequestId}` },
        RestartCount: 0,
      }),
    );
    return { out: [`server_containers=${server.containers.length + 3}`, ...inspected].join("\n") };
  }
  const stop = /^docker stop --time=\d+ '([^']+)'/.exec(script);
  if (stop) {
    for (const c of server.containers) if (c.name === stop[1]) c.state = "exited";
    const rm = /\ndocker rm -f '([^']+)'$/.exec(script);
    if (rm) server.containers = server.containers.filter((c) => c.name !== rm[1]);
  }
  return {};
}

/** apps/ssh-executor's POST /exec over the fake server. */
function fakeExecutor(server: FakeServer): ExecutorFetch {
  return async (path, init) => {
    expect(path).toBe("/exec");
    const script = (JSON.parse(init.body) as { commands: string[] }).commands.join("\n");
    server.scripts.push(script);
    const answer = answerOf(server, script);
    const events: unknown[] = [{ t: "hostkey", key: KEY_A }];
    for (const line of (answer.out ?? "").split("\n").filter((l) => l !== "")) events.push({ t: "out", line });
    for (const line of (answer.err ?? "").split("\n").filter((l) => l !== "")) events.push({ t: "err", line });
    events.push({ t: "exit", code: answer.exit ?? 0 });
    return new Response(events.map((e) => JSON.stringify(e)).join("\n") + "\n");
  };
}

/** The application's container and one of a preview. */
const newServer = (uuid: string, failing?: FakeServer["failing"]): FakeServer => ({
  scripts: [],
  containers: [
    { id: "c0", name: `${uuid}-000000000000`, pullRequestId: 0, state: "running" },
    { id: "c2", name: `${uuid}-pr-2`, pullRequestId: 2, state: "running" },
  ],
  ...(failing ? { failing } : {}),
});

// ── the worker, over the fixture's database ─────────────────────────────────

const json = (body: unknown) => new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
const answering = (body: unknown) => ({ fetch: async () => json(body) }) as unknown as Fetcher;

/** A fake DEPLOYMENT_WORKFLOW: the instances it is asked to create. */
function workflowBinding() {
  const created: Array<{ id: string; params: DeploymentWorkflowParams | ApplicationJobParams }> = [];
  return { created, binding: { create: async (o: (typeof created)[number]) => void created.push(o) } as NonNullable<Env["DEPLOYMENT_WORKFLOW"]> };
}

function envOf(bound: boolean) {
  const workflow = workflowBinding();
  const env = {
    ENVIRONMENT: "test",
    DEPLOY_ENCRYPTION_KEY: TEST_KEK,
    DEPLOY_CONSOLE_URL: "http://localhost",
    PLATFORM_DB: { connectionString: "postgres://unused" } as Hyperdrive,
    MEMBERSHIP_WORKER: answering({ data: { memberships: [] } }),
    POLICY_WORKER: answering({ data: { decision: "allow", allow: true } }),
    ...(bound ? { SSH_SESSION: {} as NonNullable<Env["SSH_SESSION"]>, DEPLOYMENT_WORKFLOW: workflow.binding } : {}),
  } as Env;
  return { env, workflow };
}

function apiOf(db: TransactionalSqlExecutor, env: Env) {
  const runners: Partial<ApiV1Runners> = {
    sql: (_e, _o, fn) => withOrg(db, ORG, fn),
    rows: (_e, _o, fn) => withOrg(db, ORG, (tx) => fn((table, where, params) => apiRows(tx, table, where ?? null, params ?? []))),
    allows: async () => true,
    org: async () => ({ id: ORG_PUBLIC, name: "Parity Team", createdAt: "2026-01-01T00:00:00.000Z" }),
  };
  return async (method: string, path: string, body?: unknown): Promise<{ status: number; body: Record<string, unknown> }> => {
    const headers = new Headers({ [API_V1_HEADERS.org]: ORG_PUBLIC, [API_V1_HEADERS.user]: actor.subjectId, [API_V1_HEADERS.abilities]: "root", [API_V1_HEADERS.canReadSensitive]: "1" });
    if (body !== undefined) headers.set("content-type", "application/json");
    const req = new Request(`https://deploy-core.internal/v1/internal/api-v1/${ORG_PUBLIC}${path}`, { method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    const res = await handleApiV1(req, env, "req_1", actor, ORG, ORG_PUBLIC, path.split("?")[0]!, runners);
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };
}

/** The Workflow's steps run at once; their names recorded. */
function stepsOf() {
  const names: string[] = [];
  const steps: DeploymentSteps = {
    do: async (name, fn) => {
      names.push(name);
      return fn();
    },
    sleep: async () => undefined,
  };
  return { steps, names };
}

const jobDeps = (db: TransactionalSqlExecutor, server: FakeServer, dispatched: DeploymentWorkflowParams[] = []) => ({
  db: () => ({ ...db, dispose: async () => undefined }) as TransactionalSqlExecutor & { dispose(): Promise<void> },
  executorFetch: (serverUuid: string) => {
    expect(serverUuid).toBe(SERVER);
    return fakeExecutor(server);
  },
  secret: TEST_KEK,
  dispatch: async (p: DeploymentWorkflowParams) => void dispatched.push(p),
});

const rows = async (db: TransactionalSqlExecutor, sql: string, params: unknown[] = []) => withOrg(db, ORG, async (tx: SqlExecutor) => (await tx.execute(sql, params)).rows as Array<Record<string, unknown>>);

/** The fixture's server, validated. */
async function validatedServer(db: TransactionalSqlExecutor) {
  await rows(db, "UPDATE deploy.server_settings SET is_reachable = true, is_usable = true, force_disabled = false WHERE server_id = 1");
  await rows(db, "UPDATE deploy.servers SET proxy = $1::json WHERE id = 1", [JSON.stringify({ type: "TRAEFIK", status: "running" })]);
  await db.execute("RESET ROLE");
  await db.execute("SELECT setval(pg_get_serial_sequence('deploy.application_deployment_queues', 'id'), (SELECT max(id) FROM deploy.application_deployment_queues))");
}

const DOCKER_IMAGE_APP = { project_uuid: PROJECT, environment_name: "production", server_uuid: SERVER, name: "whoami", docker_registry_image_name: "traefik/whoami", docker_registry_image_tag: "latest", ports_exposes: "80" };

/** A Docker image application that runs (as a deployment leaves it), with a restart counted; its uuid and id. */
async function runningApplication(db: TransactionalSqlExecutor, env: Env): Promise<{ uuid: string; id: string }> {
  const created = await apiOf(db, env)("POST", "/applications/dockerimage", DOCKER_IMAGE_APP);
  expect(created.status).toBe(201);
  const uuid = created.body.uuid as string;
  const [row] = await rows(db, "UPDATE deploy.applications SET status = 'running:healthy', restart_count = 3, container_present = true WHERE uuid = $1 RETURNING id", [uuid]);
  return { uuid, id: String(row!.id) };
}

let fixture: FixtureDatabase;
beforeAll(async () => {
  fixture = await fixtureDatabase();
}, 120_000);
afterAll(async () => fixture?.pg.close());

describe("StopApplication", () => {
  const target = (over: Partial<StopTarget> = {}): StopTarget => ({
    uuid: "app1",
    build_pack: "dockerimage",
    stop_grace_period: null,
    server_name: "main",
    server_ip: "203.0.113.10",
    server_is_reachable: true,
    server_is_usable: true,
    server_force_disabled: false,
    server_is_swarm_manager: false,
    server_is_swarm_worker: false,
    server_docker_version: "27.3.1",
    ...over,
  });
  const recording = (outputs: Record<string, string> = {}, failing: string | null = null) => {
    const asked: Array<{ commands: string[]; throwError: boolean }> = [];
    const remote = async (commands: string[], throwError = true) => {
      asked.push({ commands, throwError });
      if (failing && commands.join("\n").includes(failing)) {
        if (throwError) throw new Error(`Error response from daemon: ${failing} failed`);
        return null;
      }
      return Object.entries(outputs).find(([prefix]) => commands[0]!.startsWith(prefix))?.[1] ?? null;
    };
    return { asked, remote };
  };
  const PS = [
    JSON.stringify({ ID: "a", Names: "app1-1", Labels: "coolify.applicationUuid=app1" }),
    JSON.stringify({ ID: "b", Names: "app1-pr-3", Labels: "coolify.pullRequestId=3" }),
    JSON.stringify({ ID: "a", Names: "app1-1", Labels: "coolify.applicationUuid=app1" }),
    JSON.stringify({ ID: "c", Names: "app1-0", Labels: "coolify.pullRequestId=0" }),
  ].join("\n");

  it("stops and removes each of the application's containers within the grace period, as Coolify does", async () => {
    const r = recording({ "docker ps -a": PS });
    const outcome = await stopApplication(r.remote, target({ stop_grace_period: 60, server_docker_version: "28.1.0" }));
    expect(outcome).toEqual({ error: null, state: { status: "exited", container_present: false, restart_count: 0, last_restart_at: null, last_restart_type: null, restart_limit_reached: false } });
    expect(r.asked.map((a) => a.commands)).toEqual([
      [
        "docker ps -a --filter 'label=coolify.applicationUuid=app1' --format '{{json .}}'",
        "docker ps -a --filter 'label=coolify.applicationId' --filter 'label=com.docker.compose.project=app1' --format '{{json .}}'",
        "docker ps -a --filter 'label=coolify.applicationId' --filter 'name=app1' --format '{{json .}}'",
      ],
      // Docker 28 takes --timeout; each container once (by its ID), no preview's.
      ["docker stop --timeout=60 'app1-1'", "docker rm -f 'app1-1'"],
      ["docker stop --timeout=60 'app1-0'", "docker rm -f 'app1-0'"],
    ]);
  });

  it("with the previews' containers, a Compose application's network, the default grace period and the old flag", async () => {
    const r = recording({ "docker ps -a": PS });
    await stopApplication(r.remote, target({ build_pack: "dockercompose", stop_grace_period: 3601 }), { previewDeployments: true });
    expect(r.asked.slice(1).map((a) => [a.commands.join(" && "), a.throwError])).toEqual([
      ["docker stop --time=30 'app1-1' && docker rm -f 'app1-1'", true],
      ["docker stop --time=30 'app1-pr-3' && docker rm -f 'app1-pr-3'", true],
      ["docker stop --time=30 'app1-0' && docker rm -f 'app1-0'", true],
      ["docker network disconnect app1 coolify-proxy", false],
      ["docker network rm app1", false],
    ]);
  });

  it("answers the errors and changes nothing: a container that fails, a server that is not functional; a Swarm stack is removed", async () => {
    const failing = recording({ "docker ps -a": PS }, "docker stop --time=30 'app1-1'");
    const out = await stopApplication(failing.remote, target());
    expect(out).toEqual({ error: "Error response from daemon: docker stop --time=30 'app1-1' failed", state: null });
    // The next container is stopped all the same.
    expect(failing.asked).toHaveLength(3);

    const down = recording();
    expect(await stopApplication(down.remote, target({ server_is_reachable: false }))).toEqual({ error: "Server main is not functional.", state: null });
    expect(await stopApplication(down.remote, target({ server_ip: "1.2.3.4" }))).toEqual({ error: "Server main is not functional.", state: null });
    expect(down.asked).toEqual([]);

    const swarm = recording();
    expect(await stopApplication(swarm.remote, target({ server_is_swarm_manager: true }))).toMatchObject({ error: null, state: { container_present: false } });
    expect(swarm.asked.map((a) => a.commands)).toEqual([["docker stack rm 'app1'"]]);
  });

  it("finds no container in output that is not JSON (format_docker_command_output_to_json)", async () => {
    expect(await currentApplicationContainers(recording({ "docker ps -a": "Cannot connect to the Docker daemon" }).remote, "app1", false)).toEqual([]);
  });
});

describe("an application stopped and restarted through the API and the deployment Workflow", () => {
  it("POST /applications/{uuid}/stop queues StopApplication; the Workflow stops it and its status is exited", async () => {
    await fixture.inCase(async (db) => {
      await validatedServer(db);
      const { env, workflow } = envOf(true);
      const api = apiOf(db, env);
      const app = await runningApplication(db, env);
      const stopped = await api("POST", `/applications/${app.uuid}/stop`);
      expect(stopped).toEqual({ status: 200, body: { message: "Application stopping request queued." } });
      expect(workflow.created).toEqual([{ id: expect.stringMatching(new RegExp(`^stop-${app.uuid}-[0-9a-z]+$`)), params: { orgId: ORG, job: "stop", applicationId: app.id, dockerCleanup: true } }]);
      // $request->boolean('docker_cleanup', true)
      await api("POST", `/applications/${app.uuid}/stop?docker_cleanup=false`);
      expect((workflow.created[1]!.params as ApplicationJobParams).dockerCleanup).toBe(false);
      // GET is Coolify's "This endpoint has changed to a POST request."
      expect((await api("GET", `/applications/${app.uuid}/stop`)).status).toBe(405);

      const server = newServer(app.uuid);
      const s = stepsOf();
      const result = await runApplicationJob(s.steps, jobDeps(db, server), workflow.created[0]!.params as ApplicationJobParams);
      expect(result).toEqual({ error: null });
      expect(s.names).toEqual(["stop"]);
      // DP-202: expectStop($application, stopGracePeriodSeconds()): 30 + 300 seconds without a "stopped" notification.
      const expected = await rows(db, "SELECT resource_type, resource_id::text AS id, round(extract(epoch FROM expires_at - now())) AS seconds FROM deploy.resource_stop_expectations");
      expect(expected).toEqual([{ resource_type: "App\\Models\\Application", id: String(app.id), seconds: expect.anything() }]);
      expect(Number(expected[0]!.seconds)).toBeGreaterThan(320);
      expect(server.scripts.filter((x) => x.startsWith("docker stop"))).toEqual([`docker stop --time=30 '${app.uuid}-000000000000'\ndocker rm -f '${app.uuid}-000000000000'`]);
      // The preview's container is not the application's.
      expect(server.containers.map((c) => c.name)).toEqual([`${app.uuid}-pr-2`]);
      expect(await rows(db, "SELECT status, container_present, restart_count FROM deploy.applications WHERE uuid = $1", [app.uuid])).toEqual([{ status: "exited", container_present: false, restart_count: 0 }]);
      expect((await api("GET", `/applications/${app.uuid}`)).body).toMatchObject({ status: "exited:unhealthy" });
    });
  });

  it("a stop that fails leaves the status to the containers and answers Coolify's error", async () => {
    await fixture.inCase(async (db) => {
      await validatedServer(db);
      const { env, workflow } = envOf(true);
      const app = await runningApplication(db, env);
      await apiOf(db, env)("POST", `/applications/${app.uuid}/stop`);
      const server = newServer(app.uuid, { match: "docker stop", err: "Error response from daemon: cannot stop container" });
      const result = await runApplicationJob(stepsOf().steps, jobDeps(db, server), workflow.created[0]!.params as ApplicationJobParams);
      expect(result).toEqual({ error: "Error response from daemon: cannot stop container" });
      expect(await rows(db, "SELECT status, restart_count FROM deploy.applications WHERE uuid = $1", [app.uuid])).toEqual([{ status: "running:healthy", restart_count: 3 }]);
    });
  });

  it("POST /applications/{uuid}/restart queues a restart through the deployment Workflow (restart_only)", async () => {
    await fixture.inCase(async (db) => {
      await validatedServer(db);
      const { env, workflow } = envOf(true);
      const app = await runningApplication(db, env);
      const restarted = await apiOf(db, env)("POST", `/applications/${app.uuid}/restart`);
      expect(restarted).toEqual({ status: 200, body: { message: "Restart request queued.", deployment_uuid: expect.any(String) } });
      const deploymentUuid = restarted.body.deployment_uuid as string;
      expect(workflow.created).toEqual([{ id: deploymentUuid, params: { orgId: ORG, deploymentUuid } }]);
      expect(await rows(db, "SELECT restart_only, status FROM deploy.application_deployment_queues WHERE deployment_uuid = $1", [deploymentUuid])).toEqual([{ restart_only: true, status: "in_progress" }]);
    });
  });
});

describe("the console's Stop and status check (Heading)", () => {
  /** handleApplications over the fixture: the store the stop and the 501s read. */
  const consoleOf = (db: TransactionalSqlExecutor, env: Env) => {
    const runner: ApplicationRunner = (_e, orgId, fn) => withOrg(db, orgId, (tx) => fn({ store: { findByUuid: (uuid: string) => findApplicationByUuid(tx, uuid) } as never, encrypt: async () => "" }));
    return async (path: string, body: unknown = {}) => {
      const res = await handleApplications(env, "req_1", actor, ORG, path.split("/"), new Request(`https://x/applications/${path}`, { method: "POST", body: JSON.stringify(body) }), runner);
      return { status: res.status, body: (await res.json()) as { data?: Record<string, unknown>; error?: { message: string } } };
    };
  };

  it("Stop queues StopApplication with the Heading's docker_cleanup and its toast", async () => {
    await fixture.inCase(async (db) => {
      await validatedServer(db);
      const { env, workflow } = envOf(true);
      const app = await runningApplication(db, env);
      const stopped = await consoleOf(db, env)(`${app.uuid}/stop`, { docker_cleanup: false });
      expect(stopped).toEqual({ status: 200, body: expect.objectContaining({ data: { message: STOP_QUEUED_MESSAGE } }) });
      expect(workflow.created.map((w) => w.params)).toEqual([{ orgId: ORG, job: "stop", applicationId: app.id, dockerCleanup: false }]);
      expect((await consoleOf(db, env)("nope000000000000000000/stop")).status).toBe(404);
      // Without the Workflow, the 501 of before.
      const { env: prod } = envOf(false);
      expect((await consoleOf(db, prod)(`${app.uuid}/stop`)).body.error?.message).toBe("Stopping the application needs the SSH executor, which is not available yet.");
      expect((await consoleOf(db, prod)(`${app.uuid}/check-status`)).status).toBe(501);
    });
  });

  it("the status check sets the status from the containers (GetContainersStatus), or says the server is not functional", async () => {
    await fixture.inCase(async (db) => {
      await validatedServer(db);
      const { env } = envOf(true);
      const app = await runningApplication(db, env);
      const server = newServer(app.uuid);
      server.containers[0]!.state = "exited";
      expect(await checkApplicationStatus(jobDeps(db, server), ORG, app.uuid)).toEqual({ status: "exited" });
      server.containers[0]!.state = "running";
      expect(await checkApplicationStatus(jobDeps(db, server), ORG, app.uuid)).toEqual({ status: "running:healthy" });
      expect(await rows(db, "SELECT status FROM deploy.applications WHERE uuid = $1", [app.uuid])).toEqual([{ status: "running:healthy" }]);
      expect(await checkApplicationStatus(jobDeps(db, server), ORG, "nope")).toBeNull();
      await rows(db, "UPDATE deploy.server_settings SET is_reachable = false WHERE server_id = 1");
      expect(await checkApplicationStatus(jobDeps(db, server), ORG, app.uuid)).toEqual({ error: "Server is not functional." });
    });
  });
});

describe("deleting an application that runs (DeleteResourceJob)", () => {
  it("the Danger Zone soft-deletes it and queues the job, which cancels its deployments, cleans the server and removes the rows", async () => {
    await fixture.inCase(async (db) => {
      await validatedServer(db);
      const { env, workflow } = envOf(true);
      const app = await runningApplication(db, env);
      await rows(db, "INSERT INTO deploy.local_persistent_volumes (uuid, name, mount_path, resource_type, resource_id, org_id) VALUES ('vol-data-0000000000000001', 'data-vol', '/data', 'App\\Models\\Application', $1, $2), ('vol-shared-000000000000001', 'shared-vol', '/db', 'App\\Models\\Application', $1, $2)", [app.id, ORG]);
      await rows(db, "UPDATE deploy.local_persistent_volumes SET standalone_sqlite_id = 1 WHERE name = 'shared-vol'");
      // A deployment in progress, and one of another application queued behind it on the server.
      await rows(db, "INSERT INTO deploy.application_deployment_queues (application_id, deployment_uuid, status, server_id, org_id, created_at, updated_at) VALUES ($1, 'running-deploy-000000001', 'in_progress', 1, $2, now(), now())", [app.id, ORG]);

      const runner = (e: Env, orgId: string, fn: (c: ReturnType<typeof applicationResourcesContext>) => Promise<unknown>) => withOrg(db, orgId, (tx) => fn(applicationResourcesContext(tx, orgId, TEST_KEK, e)));
      const res = await handleApplicationResources(env, "req_1", actor, ORG, [app.uuid], new Request(`https://x/applications/${app.uuid}?delete_volumes=true`, { method: "DELETE" }), runner as never);
      expect(res.status).toBe(200);
      expect(((await res.json()) as { data: Record<string, unknown> }).data).toMatchObject({ deleted: true });
      // Soft-deleted: the environment's page and the API no longer find it.
      expect((await apiOf(db, env)("GET", `/applications/${app.uuid}`)).status).toBe(404);
      expect(await rows(db, "SELECT deleted_at IS NOT NULL AS trashed FROM deploy.applications WHERE id = $1", [app.id])).toEqual([{ trashed: true }]);
      const params = workflow.created[0]!.params as ApplicationJobParams;
      expect(workflow.created[0]!.id).toMatch(new RegExp(`^delete-${app.uuid}-`));
      expect(params).toEqual({ orgId: ORG, job: "delete", applicationId: app.id, dockerCleanup: true, delete: { delete_volumes: true, delete_connected_networks: true, delete_configurations: true, docker_cleanup: true } });

      const server = newServer(app.uuid);
      const s = stepsOf();
      const steps: DeploymentSteps = {
        ...s.steps,
        do: async (name, fn) => {
          const out = await s.steps.do(name, fn);
          // After the cancel, before the rows go: the deployment says why it ended.
          if (name === "cancel deployments") {
            const [deployment] = await rows(db, "SELECT status, logs FROM deploy.application_deployment_queues WHERE deployment_uuid = 'running-deploy-000000001'");
            expect(deployment!.status).toBe("cancelled-by-user");
            expect(String(deployment!.logs)).toContain("Deployment cancelled: the application was deleted.");
          }
          return out;
        },
      };
      expect(await runApplicationJob(steps, jobDeps(db, server), params)).toEqual({ error: null });
      expect(s.names).toEqual(["cancel deployments", "cleanup on server", "delete rows"]);
      const all = server.scripts.join("\n");
      // The previews' containers too, the configuration directory, the volume that is not shared, the network.
      expect(server.containers).toEqual([]);
      expect(all).toContain(`rm -rf /data/coolify/applications/${app.uuid}`);
      expect(all).toContain("docker volume rm -f 'data-vol'");
      expect(all).not.toContain("shared-vol");
      expect(all).toContain(`docker network disconnect ${app.uuid} coolify-proxy`);
      expect(all).toContain(`docker network rm ${app.uuid}`);
      expect(await rows(db, "SELECT count(*)::int AS n FROM deploy.applications WHERE id = $1", [app.id])).toEqual([{ n: 0 }]);
      expect(await rows(db, "SELECT count(*)::int AS n FROM deploy.local_persistent_volumes WHERE resource_id = $1", [app.id])).toEqual([{ n: 0 }]);
    });
  });

  it("DP-137: the API's delete of a Docker Compose application stops and removes every service's container, then its network", async () => {
    await fixture.inCase(async (db) => {
      await validatedServer(db);
      const { env, workflow } = envOf(true);
      const app = await runningApplication(db, env);
      await rows(db, "UPDATE deploy.applications SET build_pack = 'dockercompose' WHERE id = $1", [app.id]);
      const deleted = await apiOf(db, env)("DELETE", `/applications/${app.uuid}`);
      expect(deleted).toEqual({ status: 200, body: { message: "Application deletion request queued." } });
      // The four services of coolify-examples' internal/compose, named as the Compose parser names them.
      const server: FakeServer = { scripts: [], containers: ["api.test", "another-api", "db", "database-prod"].map((service, i) => ({ id: `c${i}`, name: `${service}-${app.uuid}-20261130T123328`, pullRequestId: 0, state: "running" as const })) };
      const result = await runApplicationJob(stepsOf().steps, jobDeps(db, server), workflow.created[0]!.params as ApplicationJobParams);
      expect(result).toEqual({ error: null });
      expect(server.containers).toEqual([]);
      const stops = server.scripts.filter((s) => s.startsWith("docker stop"));
      expect(stops).toEqual(["api.test", "another-api", "db", "database-prod"].map((service) => `docker stop --time=30 '${service}-${app.uuid}-20261130T123328'\ndocker rm -f '${service}-${app.uuid}-20261130T123328'`));
      // StopApplication removes a Compose application's network, and so does the delete's deleteConnectedNetworks().
      expect(server.scripts.filter((s) => s === `docker network rm ${app.uuid}`)).toHaveLength(2);
      expect(server.scripts.indexOf(`docker network rm ${app.uuid}`)).toBeGreaterThan(server.scripts.indexOf(stops.at(-1)!));
      expect(await rows(db, "SELECT count(*)::int AS n FROM deploy.applications WHERE id = $1", [app.id])).toEqual([{ n: 0 }]);
    });
  });

  it("the API's delete queues the same job; a server that cannot be cleaned does not keep the rows", async () => {
    await fixture.inCase(async (db) => {
      await validatedServer(db);
      const { env, workflow } = envOf(true);
      const app = await runningApplication(db, env);
      const deleted = await apiOf(db, env)("DELETE", `/applications/${app.uuid}?delete_volumes=false&docker_cleanup=false`);
      expect(deleted).toEqual({ status: 200, body: { message: "Application deletion request queued." } });
      const params = workflow.created[0]!.params as ApplicationJobParams;
      expect(params).toMatchObject({ job: "delete", dockerCleanup: false, delete: { delete_volumes: false, docker_cleanup: false } });
      // The server is gone: every command fails as a closed connection does.
      const server = newServer(app.uuid, { match: "docker", err: "ssh: connect to host 203.0.113.10 port 22: Connection refused" });
      const result = await runApplicationJob(stepsOf().steps, jobDeps(db, server), params);
      expect(result.error).toContain("Connection refused");
      expect(await rows(db, "SELECT count(*)::int AS n FROM deploy.applications WHERE id = $1", [app.id])).toEqual([{ n: 0 }]);
    });
  });
});
