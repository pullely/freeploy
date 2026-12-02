// DP-131: an application deployed end to end, as a user on stage does it — created through the API (a Docker image,
// and a public Git repository with a Dockerfile), deployed through the API's start, /deploy and the instant deploy, and
// through the console's Deploy; the deployment queued and handed to the deployment Workflow (DEPLOYMENT_WORKFLOW), whose
// steps (runDeploymentJob, the Workflow's body) run over a fake SSH executor (the SshSession's /exec) that plays a
// server with Docker; then the deployment's status, its log (the console's logs endpoint and the API's deployment) and
// the compose file written on the server, with the Traefik labels of the generated sslip.io domain. Without the
// bindings (prod) the API's deploys answer 501 as before and nothing is stored.
// DP-138: an application from a private repository — with a deploy key, and through a GitHub App — deployed the same
// way, and neither the key nor the installation token in the stored log, the Workflow's parameters or its steps' answers.
// DP-139: an application without a Dockerfile built with Nixpacks — public, and with a deploy key — the same way.
import { handleApiV1, type ApiV1Runners } from "@deploy-core-worker/api-v1/handler";
import { deploymentServiceContext, handleDeployments, type DeploymentDeps } from "@deploy-core-worker/handlers/deployments";
import { runDeploymentJob, UNATTENDED_FAILURE_LINES, type DeploymentSteps, type DeploymentWorkflowParams } from "@deploy-core-worker/deployments/job";
import { runApplicationJob, type ApplicationJobParams } from "@deploy-core-worker/deployments/application-jobs";
import { runPreviewJob } from "@deploy-core-worker/deployments/preview-jobs";
import type { Env } from "@deploy-core-worker/env";
import type { ExecutorFetch } from "@deploy-core-worker/executor";
import { aggregateFromStrings, applicationContainersScript, applicationStatusChanges, applicationStatusFrom, containerStatus } from "@deploy-core-worker/deployments/containers-status";
import { bufferedDeploymentStore } from "@deploy-core-worker/deployments/log-buffer";
import { sessionExecutor } from "@deploy-core-worker/deployments/session-executor";
import { InstallationTokens, type SourceHttp } from "@deploy-core-worker/sources/github";
import type { DeploymentStore } from "@deploy-core-worker/deployments/engine";
import { apiRows, withOrg } from "@saas/db/deploy";
import type { SqlExecutor, TransactionalSqlExecutor } from "@saas/db/hyperdrive";
import { API_V1_HEADERS } from "@saas/contracts/coolify-api";
import { fixtureDatabase, ORG_UUID, TEST_KEK, type FixtureDatabase } from "./api-v1-database.js";
import { readFileSync } from "node:fs";

const base64Decode = (b64: string): string => Buffer.from(b64, "base64").toString("utf8");

const ORG = ORG_UUID[1]!;
const ORG_PUBLIC = "org_" + "0".repeat(31) + "a";
const PROJECT = "p1alphaprojectuuid000001";
const SERVER = "s1parityserveruuid000001";
const SERVER_IP = "203.0.113.10";
const KEY_A = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
const COMMIT = "0123456789abcdef0123456789abcdef01234567";
const actor = { subjectId: `usr_${"1".padStart(32, "0")}`, subjectType: "user" };

// ── the fake server ─────────────────────────────────────────────────────────

interface Answer {
  out?: string;
  err?: string;
  exit?: number;
}

/** A server with Docker 27 and the coolify network, whose containers start and run; what it was asked is recorded. */
interface FakeServer {
  scripts: string[];
  /** Content each command wrote with `tee` (the base64 stdin the session executor sends), by the file it wrote. */
  files: Map<string, string>;
  /** Containers started by `docker compose up`, by name. */
  running: Set<string>;
  /** A command that fails: a substring of the script and its answer. */
  failing?: { match: string; answer: Answer };
  /** DP-137: a container's State other than running, by name. */
  states?: Map<string, { Status: string; Running?: boolean; Health?: { Status: string } }>;
  /** DP-137: lines `docker compose … up -d` prints, as a real pull and start does. */
  upOutput?: string[];
}

function answerOf(server: FakeServer, script: string): Answer {
  if (server.failing && script.includes(server.failing.match)) return server.failing.answer;
  // Content for a command's stdin: `echo '<base64>' | base64 -d | <command>`.
  const stdin = /^echo '([A-Za-z0-9+/=]*)' \| base64 -d \| (.*)$/s.exec(script);
  if (stdin) {
    const tee = /tee (\S+)/.exec(stdin[2]!);
    if (tee) server.files.set(tee[1]!, base64Decode(stdin[1]!));
    return {};
  }
  if (script === "docker version --format '{{.Server.Version}}'") return { out: "27.3.1" };
  if (script.startsWith("docker buildx version")) return { out: "available" };
  if (script === "echo $HOME") return { out: "/root" };
  if (script.startsWith("test -f /root/.docker/config.json")) return { out: "OK" };
  if (script.startsWith("for f in /etc/ssl/certs/ca-certificates.crt")) return { out: "/etc/ssl/certs/ca-certificates.crt" };
  // DP-139: Nixpacks in the helper container — the plan of a Node application, its type, the Dockerfile it wrote.
  if (/^docker exec \S+ bash -c 'nixpacks plan -f json /.test(script)) return { out: NIXPACKS_PLAN };
  if (/^docker exec \S+ bash -c 'nixpacks detect /.test(script)) return { out: "node" };
  if (/^docker exec \S+ bash -c 'cat \/artifacts\/\S+\/\.nixpacks\/Dockerfile'$/.test(script)) return { out: NIXPACKS_DOCKERFILE };
  // DP-136: the Compose file, read from the Git objects of the repository cloned on the server.
  if (script.includes("git ls-tree HEAD")) return { out: COMPOSE_FILE };
  if (script.includes("git ls-remote")) return { out: `${COMMIT}\trefs/heads/master` };
  // `docker compose … up -d` of a Compose application: the containers of the file it wrote start.
  if (/docker compose --env-file \S+ --project-name \S+ [^\n]* up -d/.test(script)) {
    for (const [file, content] of server.files) {
      if (file.startsWith("/artifacts/") && file.endsWith("/docker-compose.yaml")) for (const m of content.matchAll(/container_name: (\S+)/g)) server.running.add(m[1]!);
    }
    return server.upOutput ? { out: server.upOutput.join("\n") } : {};
  }
  // `docker compose … up`: the containers of the compose file the deployment wrote start.
  if (/docker compose --project-name \S+ [^\n]* up /.test(script)) {
    for (const [file, content] of server.files) {
      if (file.startsWith("/artifacts/") && file.endsWith("/docker-compose.yaml")) for (const m of content.matchAll(/container_name: (\S+)/g)) server.running.add(m[1]!);
    }
    return {};
  }
  // GetContainersStatus (DP-137): the application's containers by owner, inspected, after the server's count; a
  // Compose service's container is named <service>-<uuid>-<time>, an application's own <uuid>-<time>.
  const owned = /^container_ids=\$\(\{ docker ps -a --filter 'label=coolify\.applicationUuid=([^']+)'/.exec(script);
  if (owned) {
    const uuid = owned[1]!;
    const inspected = [...server.running].map((name) =>
      JSON.stringify({
        Name: `/${name}`,
        State: server.states?.get(name) ?? { Status: "running", Running: true },
        Labels: { "coolify.applicationUuid": uuid, "coolify.pullRequestId": "0", "com.docker.compose.service": name.startsWith(uuid) ? uuid : name.slice(0, name.indexOf(`-${uuid}`)) },
        RestartCount: 0,
      }),
    );
    return { out: [`server_containers=${server.running.size + 1}`, ...inspected].join("\n") };
  }
  if (/^docker exec \S+ bash -c 'cat \/artifacts\/\S+\/Dockerfile'$/.test(script)) return { out: "FROM golang:1-alpine AS builder\nCOPY . .\nRUN go build -o /whoami\nFROM scratch\nCOPY --from=builder /whoami /whoami\nEXPOSE 80\nENTRYPOINT [\"/whoami\"]" };
  // The application's containers by its labels, as docker ps prints them.
  if (script.startsWith("docker ps -a --filter 'label=coolify.applicationUuid=")) {
    return { out: [...server.running].map((name) => JSON.stringify({ Names: name, Status: "Up 2 seconds", State: "running", Labels: "coolify.managed=true" })).join("\n") };
  }
  if (/docker inspect --format=?'\{\{json \.State\.Health\.Status\}\}'/.test(script)) return { out: '"healthy"' };
  if (/docker inspect --format=?'\{\{json \.State\.Status\}\}'/.test(script) || script.includes("{{.State.Status}}")) return { out: '"running"' };
  return {};
}

/** apps/ssh-executor's POST /exec over the fake server. */
function fakeExecutor(server: FakeServer): ExecutorFetch {
  return async (path, init) => {
    expect(path).toBe("/exec");
    const commands = (JSON.parse(init.body) as { commands: string[] }).commands;
    const script = commands.join("\n");
    server.scripts.push(script);
    const answer = answerOf(server, script);
    const events: unknown[] = [{ t: "hostkey", key: KEY_A }];
    for (const line of (answer.out ?? "").split("\n").filter((l) => l !== "")) events.push({ t: "out", line });
    for (const line of (answer.err ?? "").split("\n").filter((l) => l !== "")) events.push({ t: "err", line });
    events.push({ t: "exit", code: answer.exit ?? 0 });
    return new Response(events.map((e) => JSON.stringify(e)).join("\n") + "\n");
  };
}

/** DP-139: what `nixpacks plan` prints for a Node application (Nixpacks 1.x), and the Dockerfile `nixpacks build -o` writes. */
const NIXPACKS_PLAN = JSON.stringify({
  providers: [],
  buildImage: "ghcr.io/railwayapp/nixpacks:ubuntu-1745885067",
  variables: { CI: "true", NIXPACKS_METADATA: "node", NODE_ENV: "production", NPM_CONFIG_PRODUCTION: "false" },
  phases: { setup: { nixPkgs: ["nodejs_22", "npm-9_x"], nixOverlays: [], nixpkgsArchive: "ffeebf0acf3ae8b29f8c7049cd911b9636efd7e7" }, install: { dependsOn: ["setup"], cmds: ["npm ci"] }, build: { dependsOn: ["install"] } },
  start: { cmd: "npm run start" },
});
const NIXPACKS_DOCKERFILE = ["FROM ghcr.io/railwayapp/nixpacks:ubuntu-1745885067", "ENTRYPOINT [\"/bin/bash\", \"-l\", \"-c\"]", "WORKDIR /app/", "COPY . /app/.", "RUN  npm ci", "CMD [\"npm run start\"]"].join("\n");

/** DP-136: the Compose file of the repository the Compose application is created from. */
const COMPOSE_FILE = ["services:", "  web:", "    image: traefik/whoami:v1.10", "    environment:", "      - SERVICE_URL_WEB_80", "      - DB_PASSWORD=${SERVICE_PASSWORD_DB}", "  db:", "    image: postgres:16-alpine", "    environment:", "      POSTGRES_PASSWORD: ${SERVICE_PASSWORD_DB}", "    volumes:", "      - db-data:/var/lib/postgresql/data", "volumes:", "  db-data:"].join("\n");

const newServer = (failing?: FakeServer["failing"]): FakeServer => ({ scripts: [], files: new Map(), running: new Set(), ...(failing ? { failing } : {}) });

// ── the worker, over the fixture's database ─────────────────────────────────

const json = (body: unknown) => new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
const answering = (body: unknown) => ({ fetch: async () => json(body) }) as unknown as Fetcher;

/** A fake DEPLOYMENT_WORKFLOW: the instances it is asked to create. */
function workflowBinding() {
  const created: Array<{ id: string; params: DeploymentWorkflowParams }> = [];
  return { created, binding: { create: async (o: { id: string; params: DeploymentWorkflowParams }) => void created.push(o) } as NonNullable<Env["DEPLOYMENT_WORKFLOW"]> };
}

function envOf(bound: boolean, workflow = workflowBinding()): { env: Env; workflow: ReturnType<typeof workflowBinding> } {
  const env = {
    ENVIRONMENT: "test",
    DEPLOY_ENCRYPTION_KEY: TEST_KEK,
    DEPLOY_CONSOLE_URL: "http://localhost",
    PLATFORM_DB: { connectionString: "postgres://unused" } as Hyperdrive,
    MEMBERSHIP_WORKER: answering({ data: { memberships: [] } }),
    POLICY_WORKER: answering({ data: { decision: "allow", allow: true } }),
    // The handlers only look at the binding's presence; the Workflow's steps get the executor below.
    ...(bound ? { SSH_SESSION: {} as NonNullable<Env["SSH_SESSION"]>, DEPLOYMENT_WORKFLOW: workflow.binding } : {}),
  } as Env;
  return { env, workflow };
}

function apiOf(db: TransactionalSqlExecutor, env: Env, fetch?: typeof globalThis.fetch) {
  const runners: Partial<ApiV1Runners> = {
    sql: (_e, _o, fn) => withOrg(db, ORG, fn),
    rows: (_e, _o, fn) => withOrg(db, ORG, (tx) => fn((table, where, params) => apiRows(tx, table, where ?? null, params ?? []))),
    allows: async () => true,
    org: async () => ({ id: ORG_PUBLIC, name: "Parity Team", createdAt: "2026-01-01T00:00:00.000Z" }),
    ...(fetch ? { providers: { fetch, sleep: async () => undefined, now: () => new Date() } } : {}),
  };
  return async (method: string, path: string, body?: unknown): Promise<{ status: number; body: Record<string, unknown> }> => {
    const headers = new Headers({ [API_V1_HEADERS.org]: ORG_PUBLIC, [API_V1_HEADERS.user]: actor.subjectId, [API_V1_HEADERS.abilities]: "root", [API_V1_HEADERS.canReadSensitive]: "1" });
    if (body !== undefined) headers.set("content-type", "application/json");
    const req = new Request(`https://deploy-core.internal/v1/internal/api-v1/${ORG_PUBLIC}${path}`, { method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    const res = await handleApiV1(req, env, "req_1", actor, ORG, ORG_PUBLIC, path.split("?")[0]!, runners);
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };
}

/** The console's deployment routes (/applications/{uuid}/deploy, …/deployments/…) over the same database. */
function consoleOf(db: TransactionalSqlExecutor, env: Env) {
  const deps: DeploymentDeps = {
    run: (e, orgId, fn) => withOrg(db, orgId, (tx) => fn(deploymentServiceContext(tx, orgId, e))),
    dispatch: async (e, orgId, deployment) => {
      await e.DEPLOYMENT_WORKFLOW!.create({ id: deployment.deployment_uuid, params: { orgId, deploymentUuid: deployment.deployment_uuid } });
    },
  };
  return async (method: string, path: string, body?: unknown): Promise<{ status: number; body: { data?: Record<string, unknown>; error?: { message: string } } }> => {
    const [pathname, query = ""] = path.split("?");
    const res = await handleDeployments(env, "req_1", actor, ORG, pathname!.split("/").filter(Boolean), new Request(`https://x/${path}`, { method, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) }), deps);
    void query;
    return { status: res.status, body: (await res.json()) as never };
  };
}

/** base_url(): the console the deployments' links open. */
const CONSOLE = "https://console.example.test";

/** The Workflow's steps run at once; their names and sleeps recorded. */
function stepsOf() {
  const names: string[] = [];
  const sleeps: number[] = [];
  /** What each step answered: what the Workflow stores between its steps (DP-138). */
  const answers: string[] = [];
  const steps: DeploymentSteps = {
    do: async (name, fn) => {
      names.push(name);
      const answer = await fn();
      answers.push(answer);
      return answer;
    },
    sleep: async (_name, seconds) => void sleeps.push(seconds),
  };
  return { steps, names, sleeps, answers };
}

/** Runs the Workflow instance the request created, over the fake server. */
async function runWorkflow(db: TransactionalSqlExecutor, server: FakeServer, params: DeploymentWorkflowParams, dispatched: DeploymentWorkflowParams[] = [], writes?: { log: number }, github?: SourceHttp) {
  const s = stepsOf();
  // DP-137: the writes of the deployment's log, counted.
  const counting = (tx: SqlExecutor): SqlExecutor => ({
    execute: (text, values) => {
      if (writes && text.startsWith("UPDATE deploy.application_deployment_queues SET logs")) writes.log++;
      return tx.execute(text, values);
    },
  });
  const result = await runDeploymentJob(
    s.steps,
    {
      db: () => ({ execute: (text, values) => counting(db).execute(text, values), transaction: (fn) => db.transaction((tx) => fn(counting(tx))), dispose: async () => undefined }) as TransactionalSqlExecutor & { dispose(): Promise<void> },
      executorFetch: (serverUuid) => {
        expect(serverUuid).toBe(SERVER);
        return fakeExecutor(server);
      },
      secret: TEST_KEK,
      dispatch: async (p) => void dispatched.push(p),
      github: github ? { http: github, tokens: new InstallationTokens(github) } : { http: { fetch: async () => new Response("{}", { status: 404 }) }, tokens: undefined as never },
      consoleUrl: CONSOLE,
    },
    params,
  );
  return { result, ...s };
}

const rows = async (db: TransactionalSqlExecutor, sql: string, params: unknown[] = []) => withOrg(db, ORG, async (tx: SqlExecutor) => (await tx.execute(sql, params)).rows as Array<Record<string, unknown>>);

/** The fixture's server, validated, with its proxy running (DP-129). */
async function validatedServer(db: TransactionalSqlExecutor) {
  await rows(db, "UPDATE deploy.server_settings SET is_reachable = true, is_usable = true, force_disabled = false WHERE server_id = 1");
  await rows(db, "UPDATE deploy.servers SET proxy = $1::json WHERE id = 1", [JSON.stringify({ type: "TRAEFIK", status: "running", redirect_enabled: true })]);
  // The fixture's deployments were inserted with their ids: new ones follow them.
  await db.execute("RESET ROLE");
  await db.execute("SELECT setval(pg_get_serial_sequence('deploy.application_deployment_queues', 'id'), (SELECT max(id) FROM deploy.application_deployment_queues))");
}

let fixture: FixtureDatabase;
beforeAll(async () => {
  fixture = await fixtureDatabase();
}, 120_000);
afterAll(async () => fixture?.pg.close());

const DOCKER_IMAGE_APP = { project_uuid: PROJECT, environment_name: "production", server_uuid: SERVER, name: "whoami", docker_registry_image_name: "traefik/whoami", docker_registry_image_tag: "latest", ports_exposes: "80" };
const DOCKERFILE_APP = { project_uuid: PROJECT, environment_name: "production", server_uuid: SERVER, name: "whoami-src", git_repository: "https://github.com/traefik/whoami", git_branch: "master", build_pack: "dockerfile", ports_exposes: "80" };

/** The compose file the deployment wrote on the server (/data/coolify/applications/{uuid}/docker-compose.yaml). */
const composeOf = (server: FakeServer, uuid: string) => server.files.get(`/data/coolify/applications/${uuid}/docker-compose.yaml`) ?? "";

describe("a Docker image application deployed through the API and the deployment Workflow", () => {
  it("is created with a generated sslip.io domain, queued by /start, and runs behind Traefik", async () => {
    await fixture.inCase(async (db) => {
      await validatedServer(db);
      const { env, workflow } = envOf(true);
      const api = apiOf(db, env);
      const created = await api("POST", "/applications/dockerimage", DOCKER_IMAGE_APP);
      expect(created.status).toBe(201);
      const uuid = created.body.uuid as string;
      expect(created.body.domains).toBe(`http://${uuid}.${SERVER_IP}.sslip.io`);

      const started = await api("POST", `/applications/${uuid}/start`);
      expect(started.status).toBe(200);
      expect(started.body).toEqual({ message: "Deployment request queued.", deployment_uuid: expect.any(String) });
      const deploymentUuid = started.body.deployment_uuid as string;
      expect(workflow.created).toEqual([{ id: deploymentUuid, params: { orgId: ORG, deploymentUuid } }]);
      expect(await rows(db, "SELECT status, is_api, commit FROM deploy.application_deployment_queues WHERE deployment_uuid = $1", [deploymentUuid])).toEqual([{ status: "in_progress", is_api: true, commit: "HEAD" }]);

      const server = newServer();
      const run = await runWorkflow(db, server, workflow.created[0]!.params);
      expect(run.result).toEqual({ thrown: null });
      expect(run.names[0]).toBe("start 0");
      // The image is pulled and started with compose, on the server's coolify network.
      expect(server.scripts.some((s) => s.includes("docker compose") && s.includes(" pull"))).toBe(true);
      expect(server.running.size).toBe(1);
      const compose = composeOf(server, uuid);
      expect(compose).toContain("image: 'traefik/whoami:latest'");
      expect(compose).toContain("traefik.enable=true");
      expect(compose).toContain(`Host(\`${uuid}.${SERVER_IP}.sslip.io\`) && PathPrefix(\`/\`)`);
      expect(compose).toContain("loadbalancer.server.port=80");
      expect(compose).toMatch(/networks:\n\s+coolify:/);

      // The deployment and the application as the console and the API read them.
      const [deployment] = await rows(db, "SELECT status FROM deploy.application_deployment_queues WHERE deployment_uuid = $1", [deploymentUuid]);
      expect(deployment).toEqual({ status: "finished" });
      expect((await rows(db, "SELECT status FROM deploy.applications WHERE uuid = $1", [uuid]))[0]!.status).toBe("running:unknown");
      const shown = await api("GET", `/deployments/${deploymentUuid}`);
      expect(shown.status).toBe(200);
      expect(shown.body).toMatchObject({ deployment_uuid: deploymentUuid, status: "finished" });
      const consoleCall = consoleOf(db, env);
      const logs = await consoleCall("GET", `${uuid}/deployments/${deploymentUuid}/logs`);
      expect(logs.status).toBe(200);
      const text = (logs.body.data as { logs: string }).logs;
      expect(text).toContain("Starting deployment of traefik/whoami:latest to parity-server.");
      expect(text).toContain("Pulling latest images from the registry.");
      expect(text).toContain("New container started.");
    });
  });

  it("is deployed by /deploy?uuid= and by the instant deploy of its creation", async () => {
    await fixture.inCase(async (db) => {
      await validatedServer(db);
      const { env, workflow } = envOf(true);
      const api = apiOf(db, env);
      const created = await api("POST", "/applications/dockerimage", { ...DOCKER_IMAGE_APP, instant_deploy: true });
      expect(created.status).toBe(201);
      const uuid = created.body.uuid as string;
      expect(workflow.created).toHaveLength(1);
      const first = workflow.created[0]!.params.deploymentUuid;
      expect(await rows(db, "SELECT status, is_api FROM deploy.application_deployment_queues WHERE deployment_uuid = $1", [first])).toEqual([{ status: "in_progress", is_api: true }]);

      // While it runs, another deploy of the same commit is skipped (Coolify's message), naming the running one.
      const again = await api("POST", `/deploy?uuid=${uuid}`);
      expect(again.status).toBe(200);
      expect(again.body).toEqual({ deployments: [{ message: "Deployment already queued for this commit.", resource_uuid: uuid, deployment_uuid: first }] });

      await runWorkflow(db, newServer(), workflow.created[0]!.params);
      const deployed = await api("POST", `/deploy?uuid=${uuid}&force=true`);
      expect(deployed.status).toBe(200);
      const second = (deployed.body.deployments as Array<Record<string, string>>)[0]!;
      expect(second).toEqual({ message: "Application whoami deployment queued.", resource_uuid: uuid, deployment_uuid: expect.any(String) });
      expect(workflow.created.map((w) => w.id)).toEqual([first, second.deployment_uuid]);
      expect(await rows(db, "SELECT force_rebuild FROM deploy.application_deployment_queues WHERE deployment_uuid = $1", [second.deployment_uuid])).toEqual([{ force_rebuild: true }]);
    });
  });

  it("a command that fails fails the deployment, with Coolify's log, and starts what was queued behind it", async () => {
    await fixture.inCase(async (db) => {
      await validatedServer(db);
      const { env, workflow } = envOf(true);
      const api = apiOf(db, env);
      const uuid = (await api("POST", "/applications/dockerimage", DOCKER_IMAGE_APP)).body.uuid as string;
      const deploymentUuid = (await api("POST", `/applications/${uuid}/start`)).body.deployment_uuid as string;
      // A second deployment waits behind the first (one deployment of an application at a time).
      const queuedUuid = (await api("POST", `/applications/${uuid}/start`, { force: true })).body.deployment_uuid as string;
      expect(await rows(db, "SELECT status FROM deploy.application_deployment_queues WHERE deployment_uuid = $1", [queuedUuid])).toEqual([{ status: "queued" }]);
      const dispatched: DeploymentWorkflowParams[] = [];
      const server = newServer({ match: "pull", answer: { err: "Error response from daemon: pull access denied for traefik/whoami", exit: 1 } });
      const run = await runWorkflow(db, server, workflow.created[0]!.params, dispatched);
      expect(run.result.thrown).not.toBeNull();
      expect(await rows(db, "SELECT status FROM deploy.application_deployment_queues WHERE deployment_uuid = $1", [deploymentUuid])).toEqual([{ status: "failed" }]);
      const logs = (await consoleOf(db, env)("GET", `${uuid}/deployments/${deploymentUuid}/logs`)).body.data as { logs: string };
      expect(logs.logs).toContain("pull access denied");
      expect(logs.logs).toContain("Deployment failed");
      expect(dispatched).toEqual([{ orgId: ORG, deploymentUuid: queuedUuid }]);
      expect(await rows(db, "SELECT status FROM deploy.application_deployment_queues WHERE deployment_uuid = $1", [queuedUuid])).toEqual([{ status: "in_progress" }]);
    });
  });

  it("a step that cannot run at all fails the deployment as Coolify fails a stopped worker's", async () => {
    await fixture.inCase(async (db) => {
      await validatedServer(db);
      const { env, workflow } = envOf(true);
      const api = apiOf(db, env);
      const uuid = (await api("POST", "/applications/dockerimage", DOCKER_IMAGE_APP)).body.uuid as string;
      const deploymentUuid = (await api("POST", `/applications/${uuid}/start`)).body.deployment_uuid as string;
      // The database cannot be reached for the second step (a dropped connection): the step throws.
      let opened = 0;
      const dbOf = () => {
        if (++opened === 2) throw new Error("the database could not be reached");
        return { ...db, dispose: async () => undefined };
      };
      const s = stepsOf();
      await expect(runDeploymentJob(s.steps, { db: dbOf, executorFetch: () => fakeExecutor(newServer()), secret: TEST_KEK, dispatch: async () => undefined }, workflow.created[0]!.params)).rejects.toThrow("the database could not be reached");
      expect(s.names[s.names.length - 1]).toBe("fail unattended");
      expect(await rows(db, "SELECT status FROM deploy.application_deployment_queues WHERE deployment_uuid = $1", [deploymentUuid])).toEqual([{ status: "failed" }]);
      const logs = (await consoleOf(db, env)("GET", `${uuid}/deployments/${deploymentUuid}/logs?all=1`)).body.data as { logs: string };
      expect(logs.logs).toContain(UNATTENDED_FAILURE_LINES[1]);
    });
  });
});

describe("a public Git repository with a Dockerfile deployed through the console's Deploy and the Workflow", () => {
  it("is cloned, built with docker build on the server, and started behind Traefik", async () => {
    await fixture.inCase(async (db) => {
      await validatedServer(db);
      const { env, workflow } = envOf(true);
      const api = apiOf(db, env);
      const created = await api("POST", "/applications/public", DOCKERFILE_APP);
      expect(created.status).toBe(201);
      const uuid = created.body.uuid as string;
      expect(created.body.domains).toBe(`http://${uuid}.${SERVER_IP}.sslip.io`);

      const queued = await consoleOf(db, env)("POST", `${uuid}/deploy`, {});
      expect(queued.status).toBe(201);
      const deploymentUuid = queued.body.data!.deploymentUuid as string;
      expect(workflow.created.map((w) => w.id)).toEqual([deploymentUuid]);

      const server = newServer();
      const run = await runWorkflow(db, server, workflow.created[0]!.params);
      expect(run.result).toEqual({ thrown: null });
      const all = server.scripts.join("\n");
      // check_git_if_build_needed, clone_repository, build_image, then the compose file and its start.
      expect(all).toMatch(/git ls-remote -- \S*https:\/\/github.com\/traefik\/whoami\S* \S*refs\/heads\/master/);
      expect(all).toContain("git clone");
      expect(all).toContain("docker build");
      expect(all).toContain(`${uuid}:${COMMIT}`);
      expect(server.running.size).toBe(1);
      const compose = composeOf(server, uuid);
      expect(compose).toContain(`image: '${uuid}:${COMMIT}'`);
      expect(compose).toContain(`Host(\`${uuid}.${SERVER_IP}.sslip.io\`) && PathPrefix(\`/\`)`);
      expect(await rows(db, "SELECT status, commit FROM deploy.application_deployment_queues WHERE deployment_uuid = $1", [deploymentUuid])).toEqual([{ status: "finished", commit: COMMIT }]);
      const shown = await consoleOf(db, env)("GET", `${uuid}/deployments/${deploymentUuid}`);
      expect(shown.body.data).toMatchObject({ deployment: expect.objectContaining({ status: "finished" }) });
      const logs = ((await consoleOf(db, env)("GET", `${uuid}/deployments/${deploymentUuid}/logs`)).body.data as { logs: string }).logs;
      expect(logs).toContain("Building docker image started.");
      expect(logs).toContain("Building docker image completed.");
    });
  });

  it("is deployed by the API's /start too", async () => {
    await fixture.inCase(async (db) => {
      await validatedServer(db);
      const { env, workflow } = envOf(true);
      const api = apiOf(db, env);
      const uuid = (await api("POST", "/applications/public", DOCKERFILE_APP)).body.uuid as string;
      const started = await api("POST", `/applications/${uuid}/start`);
      expect(started.body).toEqual({ message: "Deployment request queued.", deployment_uuid: expect.any(String) });
      const run = await runWorkflow(db, newServer(), workflow.created[0]!.params);
      expect(run.result).toEqual({ thrown: null });
      expect((await api("GET", `/deployments/${started.body.deployment_uuid as string}`)).body).toMatchObject({ status: "finished" });
    });
  });
});

describe("a Docker Compose application from a public repository, through the API and the Workflow (DP-136)", () => {
  const COMPOSE_APP = { project_uuid: PROJECT, environment_name: "production", server_uuid: SERVER, name: "compose-demo", git_repository: "https://github.com/coollabsio/coolify-examples", git_branch: "main", build_pack: "dockercompose", docker_compose_location: "/docker-compose.yaml" };

  it("is created and deployed at once: its file read on the server, parsed, and its services started behind Traefik", async () => {
    await fixture.inCase(async (db) => {
      await validatedServer(db);
      const { env, workflow } = envOf(true);
      const api = apiOf(db, env);
      const created = await api("POST", "/applications/public", { ...COMPOSE_APP, instant_deploy: true });
      expect(created.status).toBe(201);
      const uuid = created.body.uuid as string;
      // A Compose application gets no domain of its own: its services get theirs from the file.
      expect(created.body.domains).toBeNull();
      expect(workflow.created).toHaveLength(1);
      const deploymentUuid = workflow.created[0]!.id;

      const server = newServer();
      const run = await runWorkflow(db, server, workflow.created[0]!.params as DeploymentWorkflowParams);
      expect(run.result).toEqual({ thrown: null });
      const all = server.scripts.join("\n");
      // check_git_if_build_needed and clone_repository in the helper; the Compose file read on the server.
      expect(all).toContain("git clone");
      expect(all).toContain("git ls-remote -- 'https://github.com/coollabsio/coolify-examples'\n");
      expect(all).toContain("git clone --quiet --depth=1 --recurse-submodules --shallow-submodules --no-checkout -b");
      expect(all).toContain(`--project-name ${uuid} --project-directory /artifacts/${deploymentUuid} -f /artifacts/${deploymentUuid}/docker-compose.yaml pull --ignore-buildable '\\''web'\\'' '\\''db'\\''`);
      expect(all).toContain(`--project-name ${uuid} --project-directory /artifacts/${deploymentUuid} -f /artifacts/${deploymentUuid}/docker-compose.yaml up -d`);
      expect([...server.running].sort()).toEqual([expect.stringMatching(new RegExp(`^db-${uuid}-\\d{8}T\\d{6}$`)), expect.stringMatching(new RegExp(`^web-${uuid}-\\d{8}T\\d{6}$`))]);
      // The file deployed: the web service routed by Traefik to its generated domain, the volume renamed.
      const compose = composeOf(server, uuid);
      expect(compose).toMatch(new RegExp(`traefik\\.http\\.routers\\.http-0-${uuid}-web-[0-9a-f]{4}\\.rule=Host\\(\`web-${uuid}\\.${SERVER_IP.replaceAll(".", "\\.")}\\.sslip\\.io\`\\) && PathPrefix\\(\`/\`\\)`));
      expect(compose).toMatch(new RegExp(`traefik\\.http\\.services\\.http-0-${uuid}-web-[0-9a-f]{4}\\.loadbalancer\\.server\\.port=80`));
      expect(compose).toContain(`${uuid}_db-data:/var/lib/postgresql/data`);
      expect(server.files.get(`/data/coolify/applications/${uuid}/.env`)).toContain(`SERVICE_URL_WEB=http://web-${uuid}.${SERVER_IP}.sslip.io`);

      // What the parse stored: the files, the domains, the variables and the volume.
      const [application] = await rows(db, "SELECT docker_compose_raw, docker_compose, docker_compose_domains FROM deploy.applications WHERE uuid = $1", [uuid]);
      expect(application!.docker_compose_raw).toBe(COMPOSE_FILE);
      expect(application!.docker_compose).toContain(`container_name: web-${uuid}-`);
      expect(JSON.parse(String(application!.docker_compose_domains))).toEqual({ web: { domain: `http://web-${uuid}.${SERVER_IP}.sslip.io:80` } });
      const variables = await rows(db, "SELECT \"key\", is_preview FROM deploy.environment_variables WHERE resourceable_id = (SELECT id FROM deploy.applications WHERE uuid = $1) ORDER BY id", [uuid]);
      expect(variables.filter((v) => v.is_preview === false).map((v) => v.key)).toEqual(["SERVICE_PASSWORD_DB", "SERVICE_URL_WEB_80", "SERVICE_URL_WEB", "SERVICE_FQDN_WEB"]);
      expect(variables.some((v) => v.key === "SERVICE_PASSWORD_DB" && v.is_preview === true)).toBe(false);
      expect(await rows(db, "SELECT name, mount_path FROM deploy.local_persistent_volumes WHERE resource_id = (SELECT id FROM deploy.applications WHERE uuid = $1)", [uuid])).toEqual([{ name: `${uuid}_db-data`, mount_path: "/var/lib/postgresql/data" }]);
      expect(await rows(db, "SELECT status FROM deploy.application_deployment_queues WHERE deployment_uuid = $1", [deploymentUuid])).toEqual([{ status: "finished" }]);
      const logs = ((await consoleOf(db, env)("GET", `${uuid}/deployments/${deploymentUuid}/logs`)).body.data as { logs: string }).logs;
      expect(logs).toContain("Starting deployment of compose-demo to parity-server.");
      expect(logs).toContain("Pulling & building required images.");
      expect(logs).toContain("Starting new application.");
      expect(logs).toContain("New container started.");
    });
  });

  it("without the instant deploy, LoadComposeFile runs as an application job of the Workflow", async () => {
    await fixture.inCase(async (db) => {
      await validatedServer(db);
      const { env, workflow } = envOf(true);
      const api = apiOf(db, env);
      const created = await api("POST", "/applications/public", COMPOSE_APP);
      expect(created.status).toBe(201);
      const uuid = created.body.uuid as string;
      expect(workflow.created).toHaveLength(1);
      const params = workflow.created[0]!.params as unknown as ApplicationJobParams;
      expect(params).toMatchObject({ orgId: ORG, job: "load-compose", dockerCleanup: false });
      const server = newServer();
      const result = await runApplicationJob(stepsOf().steps, { db: () => ({ ...db, dispose: async () => undefined }), executorFetch: () => fakeExecutor(server), secret: TEST_KEK, dispatch: async () => undefined }, params);
      expect(result).toEqual({ error: null });
      expect(server.scripts[0]).toBe("git ls-remote -- 'https://github.com/coollabsio/coolify-examples'");
      const [application] = await rows(db, "SELECT docker_compose_raw, docker_compose_domains FROM deploy.applications WHERE uuid = $1", [uuid]);
      expect(application).toEqual({ docker_compose_raw: COMPOSE_FILE, docker_compose_domains: `{"web":{"domain":"http:\\/\\/web-${uuid}.${SERVER_IP}.sslip.io:80"}}` });
      // Nothing runs on the server but the read: the application is not deployed.
      expect(server.running.size).toBe(0);
    });
  });

  it("a file the server cannot find fails the deployment with Coolify's message", async () => {
    await fixture.inCase(async (db) => {
      await validatedServer(db);
      const { env, workflow } = envOf(true);
      const api = apiOf(db, env);
      await api("POST", "/applications/public", { ...COMPOSE_APP, instant_deploy: true });
      const server = newServer({ match: "git ls-tree HEAD", answer: { err: "No such file", exit: 1 } });
      const run = await runWorkflow(db, server, workflow.created[0]!.params as DeploymentWorkflowParams);
      expect(run.result).toEqual({ thrown: "RuntimeException: Docker Compose file not found at: /docker-compose.yaml (branch: main)\n\nCheck if you used the right extension (.yaml or .yml) in the compose file name." });
      expect(await rows(db, "SELECT status FROM deploy.application_deployment_queues WHERE deployment_uuid = $1", [workflow.created[0]!.id])).toEqual([{ status: "failed" }]);
    });
  });

  it("without the bindings (prod), its creation answers 501 as before", async () => {
    await fixture.inCase(async (db) => {
      await validatedServer(db);
      const { env } = envOf(false);
      const r = await apiOf(db, env)("POST", "/applications/public", COMPOSE_APP);
      expect(r.status).toBe(501);
    });
  });
});

describe("an application from a private repository, through the API and the Workflow (DP-138)", () => {
  // The fixture's ECDSA key (not the server's), as a deploy key; and the fixture's GitHub App of DP-93, with its RSA key.
  const DEPLOY_KEY_UUID = "k2unusedprivatekey000002";
  const DEPLOY_KEY_TEXT = readFileSync(new URL("../fixtures/ssh-keys/ecdsa256.openssh", import.meta.url), "utf8");
  const APP_SQL =
    "insert into deploy.github_apps (id, uuid, name, organization, api_url, html_url, custom_user, custom_port, app_id, installation_id, client_id, is_system_wide, is_public, private_key_id, org_id, created_at, updated_at) values (3, 'j3parityrsaapp0000000003', 'RSA App', 'parity-org', 'https://api.github.com', 'https://github.com', 'git', 22, 1003, 2003, 'Iv1.parity3', false, false, 4, deploy.current_org(), '2025-12-03 00:00:00', '2025-12-03 00:00:00')";
  const TOKEN = "ghs_SecretInstallationToken0123456789";
  /** GitHub: the installation token and the repository; every request recorded. */
  function github(asked: string[] = [], comments: Array<{ method: string; body: { body: string } }> = []): SourceHttp & { fetch: typeof globalThis.fetch } {
    const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const method = (init?.method ?? "GET").toUpperCase();
      asked.push(`${method} ${url}`);
      if (method === "POST" && url === "https://api.github.com/app/installations/2003/access_tokens") return new Response(JSON.stringify({ token: TOKEN, expires_at: "2099-01-01T00:00:00Z" }), { status: 201, headers: { "content-type": "application/json" } });
      if (url === "https://api.github.com/repos/acme/private") return new Response(JSON.stringify({ id: 4242, full_name: "acme/private", private: true }), { headers: { "content-type": "application/json" } });
      // DP-144: the pull request comment of a preview, created and then updated.
      if (method === "POST" && url === "https://api.github.com/repos/acme/private/issues/7/comments") {
        comments.push({ method, body: JSON.parse(String(init?.body)) as { body: string } });
        return new Response(JSON.stringify({ id: 555 }), { status: 201, headers: { "content-type": "application/json" } });
      }
      if (method === "PATCH" && url === "https://api.github.com/repos/acme/private/issues/comments/555") {
        comments.push({ method, body: JSON.parse(String(init?.body)) as { body: string } });
        return new Response(JSON.stringify({ id: 555 }), { headers: { "content-type": "application/json" } });
      }
      return new Response(JSON.stringify({ message: "Not Found" }), { status: 404 });
    }) as typeof globalThis.fetch;
    return { fetch, sleep: async () => undefined };
  }
  const keyLines = DEPLOY_KEY_TEXT.split("\n").filter((line) => line !== "" && !line.startsWith("-----"));
  /** Neither the deploy key (its PEM lines, its base64) nor the installation token in the text. */
  function expectNoSecret(what: string, text: string, keyBase64: string | null): void {
    expect([what, text.includes(TOKEN) || text.includes(encodeURIComponent(TOKEN))]).toEqual([what, false]);
    for (const line of keyLines) expect([what, text.includes(line)]).toEqual([what, false]);
    if (keyBase64 !== null) expect([what, text.includes(keyBase64)]).toEqual([what, false]);
  }
  /** The stored log, as the database holds it, and the deployment row's other columns. */
  const storedDeployment = async (db: TransactionalSqlExecutor, deploymentUuid: string) => JSON.stringify(await rows(db, "SELECT * FROM deploy.application_deployment_queues WHERE deployment_uuid = $1", [deploymentUuid]));
  const DEPLOY_KEY_APP = { project_uuid: PROJECT, environment_name: "production", server_uuid: SERVER, name: "private-src", private_key_uuid: DEPLOY_KEY_UUID, git_repository: "git@github.com:acme/private.git", git_branch: "main", build_pack: "dockerfile", ports_exposes: "80" };
  const GITHUB_APP_APP = { project_uuid: PROJECT, environment_name: "production", server_uuid: SERVER, name: "private-app", github_app_uuid: "j3parityrsaapp0000000003", git_repository: "acme/private", git_branch: "main", build_pack: "dockerfile", ports_exposes: "80" };

  it("with a deploy key: the key written in the helper container for the clone, and nowhere in the log or the Workflow", async () => {
    await fixture.inCase(async (db) => {
      await validatedServer(db);
      const { env, workflow } = envOf(true);
      const created = await apiOf(db, env)("POST", "/applications/private-deploy-key", { ...DEPLOY_KEY_APP, instant_deploy: true });
      expect(created.status).toBe(201);
      const uuid = created.body.uuid as string;
      expect(workflow.created).toHaveLength(1);
      const deploymentUuid = workflow.created[0]!.id;
      const server = newServer();
      const run = await runWorkflow(db, server, workflow.created[0]!.params);
      expect(run.result).toEqual({ thrown: null });
      const keyFile = `/root/.ssh/id_rsa_coolify_${deploymentUuid}`;
      // gitSshKeySetupCommands(): the key written in the helper, made private, then given to ssh for ls-remote and the clone.
      const write = server.scripts.find((script) => script.includes(`| base64 -d | tee ${keyFile} > /dev/null`));
      expect(write).toBeDefined();
      const keyBase64 = /echo '\\''([A-Za-z0-9+/=]+)'\\'' \| base64 -d \| tee/.exec(write!)![1]!;
      expect(Buffer.from(keyBase64, "base64").toString("utf8").trim()).toBe(DEPLOY_KEY_TEXT.trim());
      expect(server.scripts.some((script) => script.includes(`chmod 600 ${keyFile}`))).toBe(true);
      const ssh = `-i ${keyFile} -o IdentitiesOnly=yes" git`;
      expect(server.scripts.filter((script) => script.includes(ssh) && script.includes("ls-remote")).length).toBe(1);
      expect(server.scripts.some((script) => script.includes(ssh) && script.includes(" clone ") && script.includes("git@github.com:acme/private.git"))).toBe(true);
      expect(server.running.size).toBe(1);
      expect(composeOf(server, uuid)).toContain(`image: '${uuid}:${COMMIT}'`);
      expect(await rows(db, "SELECT status FROM deploy.application_deployment_queues WHERE deployment_uuid = $1", [deploymentUuid])).toEqual([{ status: "finished" }]);
      // Never stored: not in the log (its commands included), not in what the Workflow keeps.
      expectNoSecret("the stored deployment", await storedDeployment(db, deploymentUuid), keyBase64);
      expectNoSecret("the Workflow's parameters", JSON.stringify(workflow.created), keyBase64);
      for (const answer of run.answers) expectNoSecret("a step's answer", answer, keyBase64);
    });
  });

  it("with a GitHub App: the installation token asked of GitHub in the step, in the clone URL, and nowhere in the log or the Workflow", async () => {
    await fixture.inCase(async (db) => {
      await validatedServer(db);
      await rows(db, APP_SQL);
      const { env, workflow } = envOf(true);
      const asked: string[] = [];
      const http = github(asked);
      const created = await apiOf(db, env, http.fetch)("POST", "/applications/private-github-app", { ...GITHUB_APP_APP, instant_deploy: true });
      expect(created.status).toBe(201);
      const uuid = created.body.uuid as string;
      expect((await rows(db, "SELECT source_id, repository_project_id FROM deploy.applications WHERE uuid = $1", [uuid]))[0]).toEqual({ source_id: 3, repository_project_id: 4242 });
      const deploymentUuid = workflow.created[0]!.id;
      asked.length = 0;
      const server = newServer();
      const run = await runWorkflow(db, server, workflow.created[0]!.params, [], undefined, http);
      expect(run.result).toEqual({ thrown: null });
      // update_repository_project_id(), with a token the step asked for.
      expect(asked).toEqual(["POST https://api.github.com/app/installations/2003/access_tokens", "GET https://api.github.com/repos/acme/private"]);
      const all = server.scripts.join("\n");
      expect(all).toContain(`git ls-remote -- '\\''https://x-access-token:${TOKEN}@github.com/acme/private.git'\\''`);
      expect(all).toContain(`-c '\\''url.https://x-access-token:${TOKEN}@github.com/.insteadOf=https://github.com/'\\''`);
      expect(all).toMatch(/ clone [^\n]*'\\''https:\/\/x-access-token:ghs_\w+@github\.com\/acme\/private\.git'\\''/);
      expect(server.running.size).toBe(1);
      expect(await rows(db, "SELECT status FROM deploy.application_deployment_queues WHERE deployment_uuid = $1", [deploymentUuid])).toEqual([{ status: "finished" }]);
      expectNoSecret("the stored deployment", await storedDeployment(db, deploymentUuid), null);
      expectNoSecret("the Workflow's parameters", JSON.stringify(workflow.created), null);
      for (const answer of run.answers) expectNoSecret("a step's answer", answer, null);
    });
  });

  it("DP-143/144: a GitHub App's pull request deployed as a preview: its head fetched, its container `-pr-7`, its comment created and updated", async () => {
    await fixture.inCase(async (db) => {
      await validatedServer(db);
      await rows(db, APP_SQL);
      const { env, workflow } = envOf(true);
      const asked: string[] = [];
      const comments: Array<{ method: string; body: { body: string } }> = [];
      const http = github(asked, comments);
      const uuid = (await apiOf(db, env, http.fetch)("POST", "/applications/private-github-app", { ...GITHUB_APP_APP, domains: "https://app.example.com" })).body.uuid as string;
      const opened = await apiOf(db, env, http.fetch)("POST", `/applications/${uuid}/previews`, { pull_request_id: 7, pull_request_html_url: "https://github.com/acme/private/pull/7", git_type: "github" });
      expect(opened.status).toBe(201);
      expect(opened.body.message).toBe("Preview deployment queued.");
      const deploymentUuid = opened.body.deployment_uuid as string;
      expect(workflow.created.map((w) => w.id)).toEqual([deploymentUuid]);
      const server = newServer();
      const run = await runWorkflow(db, server, workflow.created[0]!.params, [], undefined, http);
      expect(run.result).toEqual({ thrown: null });
      const all = server.scripts.join("\n");
      expect(all).toContain("refs/pull/7/head");
      expect(all).toContain("git fetch origin '\\''pull/7/head:pr-7-coolify'\\''");
      expect([...server.running]).toEqual([`${uuid}-pr-7`]);
      const compose = server.files.get(`/data/coolify/applications/${uuid}-pr-7/docker-compose-pr-7.yaml`) ?? "";
      expect(compose).toContain("Host(`7.app.example.com`)");
      expect(compose).toContain("coolify.pullRequestId=7");
      // ApplicationPullRequestUpdateJob: "in progress" created, "ready" updated, the comment's id kept on the preview.
      expect(comments.map((c) => [c.method, c.body.body.split("\n")[0]])).toEqual([
        ["POST", "The preview deployment for **private-app** is in progress. 🟡"],
        ["PATCH", "The preview deployment for **private-app** is ready. 🟢"],
      ]);
      expect(comments[1]!.body.body).toContain("[Open Preview](https://7.app.example.com) | ");
      expect(await rows(db, "SELECT fqdn, pull_request_issue_comment_id FROM deploy.application_previews WHERE pull_request_id = 7 AND application_id = (SELECT id FROM deploy.applications WHERE uuid = $1)", [uuid])).toEqual([{ fqdn: "https://7.app.example.com", pull_request_issue_comment_id: "555" }]);
      expect(await rows(db, "SELECT status, pull_request_id FROM deploy.application_deployment_queues WHERE deployment_uuid = $1", [deploymentUuid])).toEqual([{ status: "finished", pull_request_id: 7 }]);
      // The installation token: in the clone and the comments' requests only, never stored.
      expectNoSecret("the stored deployment", await storedDeployment(db, deploymentUuid), null);
      expectNoSecret("the Workflow's parameters", JSON.stringify(workflow.created), null);
      for (const answer of run.answers) expectNoSecret("a step's answer", answer, null);
    });
  });

  /** DP-201: GitHub's Deployments API besides github(): every request to it recorded with its body. */
  function githubWithDeployments(sent: Array<{ method: string; url: string; body?: unknown }>, failStatuses = false): SourceHttp & { fetch: typeof globalThis.fetch } {
    const base = github();
    const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const method = (init?.method ?? "GET").toUpperCase();
      const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
      if (/\/repos\/acme\/private\/(deployments|pulls\/)/.test(url)) {
        expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${TOKEN}`);
        sent.push({ method, url, ...(init?.body ? { body: JSON.parse(String(init.body)) as unknown } : {}) });
        if (method === "GET" && url.endsWith("/pulls/7")) return json({ head: { ref: "feature", sha: COMMIT, repo: { full_name: "acme/private" } }, base: { repo: { full_name: "acme/private" } } });
        if (method === "POST" && url.endsWith("/deployments")) return json({ id: 9001 }, 201);
        if (method === "POST" && url.endsWith("/statuses")) return failStatuses ? json({ message: "Server Error" }, 500) : json({ id: 1 }, 201);
      }
      return base.fetch(input, init);
    }) as typeof globalThis.fetch;
    return { fetch, sleep: async () => undefined };
  }
  /** The status's log_url: the deployment's page on the console. */
  async function logUrl(db: TransactionalSqlExecutor, uuid: string, deploymentUuid: string): Promise<string> {
    const env0 = (await rows(db, "SELECT e.uuid FROM deploy.environments e JOIN deploy.applications a ON a.environment_id = e.id WHERE a.uuid = $1", [uuid]))[0]!.uuid as string;
    return `${CONSOLE}/project/${PROJECT}/environment/${env0}/application/${uuid}/deployment/${deploymentUuid}`;
  }
  const WRITE_DEPLOYMENTS = "UPDATE deploy.github_apps SET deployments = 'write' WHERE id = 3";
  const githubState = (db: TransactionalSqlExecutor, deploymentUuid: string) =>
    rows(db, "SELECT status, github_deployment_id::text AS id, github_deployment_state FROM deploy.application_deployment_queues WHERE deployment_uuid = $1", [deploymentUuid]);

  it("DP-201: an App with Deployments write — the GitHub Deployment created, in progress, then success with its URL; the token never stored", async () => {
    await fixture.inCase(async (db) => {
      await validatedServer(db);
      await rows(db, APP_SQL);
      await rows(db, WRITE_DEPLOYMENTS);
      const { env, workflow } = envOf(true);
      const sent: Array<{ method: string; url: string; body?: unknown }> = [];
      const http = githubWithDeployments(sent);
      const created = await apiOf(db, env, http.fetch)("POST", "/applications/private-github-app", { ...GITHUB_APP_APP, domains: "https://app.example.com", instant_deploy: true });
      expect(created.status).toBe(201);
      const uuid = created.body.uuid as string;
      const deploymentUuid = workflow.created[0]!.id;
      const run = await runWorkflow(db, newServer(), workflow.created[0]!.params, [], undefined, http);
      expect(run.result).toEqual({ thrown: null });
      const log = await logUrl(db, uuid, deploymentUuid);
      // SyncGithubDeploymentJob's requests, in order: the builders' (held to Coolify's goldens), Coolify reading Freeploy.
      expect(sent).toEqual([
        {
          method: "POST",
          url: "https://api.github.com/repos/acme/private/deployments",
          // ref(): the deployment's commit is still HEAD when it starts, so the branch.
          body: { ref: "main", environment: "private-app", description: "Freeploy deployment", auto_merge: false, required_contexts: [], transient_environment: false, production_environment: true },
        },
        { method: "POST", url: "https://api.github.com/repos/acme/private/deployments/9001/statuses", body: { state: "in_progress", description: "Deploying with Freeploy.", log_url: log } },
        { method: "POST", url: "https://api.github.com/repos/acme/private/deployments/9001/statuses", body: { state: "success", description: "Deployed with Freeploy.", log_url: log, environment_url: "https://app.example.com" } },
      ]);
      expect(run.names.filter((n) => n.startsWith("github deployment"))).toHaveLength(2);
      expect(await githubState(db, deploymentUuid)).toEqual([{ status: "finished", id: "9001", github_deployment_state: "success" }]);
      expectNoSecret("the stored deployment", await storedDeployment(db, deploymentUuid), null);
      expectNoSecret("the Workflow's parameters", JSON.stringify(workflow.created), null);
      for (const answer of run.answers) expectNoSecret("a step's answer", answer, null);
    });
  });

  it("DP-201: GitHub failing a status fails nothing: the deployment finishes, and the GitHub Deployment's id is kept", async () => {
    await fixture.inCase(async (db) => {
      await validatedServer(db);
      await rows(db, APP_SQL);
      await rows(db, WRITE_DEPLOYMENTS);
      const { env, workflow } = envOf(true);
      const sent: Array<{ method: string; url: string; body?: unknown }> = [];
      const http = githubWithDeployments(sent, true);
      await apiOf(db, env, http.fetch)("POST", "/applications/private-github-app", { ...GITHUB_APP_APP, instant_deploy: true });
      const deploymentUuid = workflow.created[0]!.id;
      const run = await runWorkflow(db, newServer(), workflow.created[0]!.params, [], undefined, http);
      expect(run.result).toEqual({ thrown: null });
      expect(run.answers.filter((_a, i) => run.names[i]!.startsWith("github deployment"))).toEqual(['"failed"', '"failed"']);
      // The next sync does not create another GitHub Deployment.
      expect(await githubState(db, deploymentUuid)).toEqual([{ status: "finished", id: "9001", github_deployment_state: null }]);
      expect(sent.filter((r) => r.url.endsWith("/deployments"))).toHaveLength(1);
    });
  });

  it("DP-201: without the Deployments permission nothing is sent, and no step is added", async () => {
    await fixture.inCase(async (db) => {
      await validatedServer(db);
      await rows(db, APP_SQL);
      const { env, workflow } = envOf(true);
      const sent: Array<{ method: string; url: string; body?: unknown }> = [];
      const http = githubWithDeployments(sent);
      await apiOf(db, env, http.fetch)("POST", "/applications/private-github-app", { ...GITHUB_APP_APP, instant_deploy: true });
      const run = await runWorkflow(db, newServer(), workflow.created[0]!.params, [], undefined, http);
      expect(run.result).toEqual({ thrown: null });
      expect(sent).toEqual([]);
      expect(run.names.some((n) => n.startsWith("github deployment"))).toBe(false);
    });
  });

  it("DP-201: a preview's GitHub Deployment is transient, on the pull request's head branch, and goes inactive when the pull request closes", async () => {
    await fixture.inCase(async (db) => {
      await validatedServer(db);
      await rows(db, APP_SQL);
      await rows(db, WRITE_DEPLOYMENTS);
      const { env, workflow } = envOf(true);
      const sent: Array<{ method: string; url: string; body?: unknown }> = [];
      const http = githubWithDeployments(sent);
      const uuid = (await apiOf(db, env, http.fetch)("POST", "/applications/private-github-app", { ...GITHUB_APP_APP, domains: "https://app.example.com" })).body.uuid as string;
      const opened = await apiOf(db, env, http.fetch)("POST", `/applications/${uuid}/previews`, { pull_request_id: 7, pull_request_html_url: "https://github.com/acme/private/pull/7", git_type: "github" });
      const deploymentUuid = opened.body.deployment_uuid as string;
      const run = await runWorkflow(db, newServer(), workflow.created[0]!.params, [], undefined, http);
      expect(run.result).toEqual({ thrown: null });
      expect(sent.map((r) => `${r.method} ${r.url.replace("https://api.github.com", "")}`)).toEqual([
        "GET /repos/acme/private/pulls/7",
        "POST /repos/acme/private/deployments",
        "POST /repos/acme/private/deployments/9001/statuses",
        "POST /repos/acme/private/deployments/9001/statuses",
      ]);
      expect(sent[1]!.body).toEqual({ ref: "feature", environment: "private-app (preview)", description: "Freeploy preview for PR #7", auto_merge: false, required_contexts: [], transient_environment: true, production_environment: false });
      expect((sent[3]!.body as { environment_url?: string }).environment_url).toBe("https://7.app.example.com");
      // CleanupPreviewDeployment: deactivatePullRequest() first.
      sent.length = 0;
      const app = (await rows(db, "SELECT id FROM deploy.applications WHERE uuid = $1", [uuid]))[0]!;
      const preview = (await rows(db, "SELECT id FROM deploy.application_previews WHERE application_id = $1 AND pull_request_id = 7", [app.id]))[0]!;
      const s = stepsOf();
      await runPreviewJob(
        s.steps,
        {
          db: () => ({ execute: (text: string, values?: unknown[]) => db.execute(text, values), transaction: db.transaction.bind(db), dispose: async () => undefined }) as TransactionalSqlExecutor & { dispose(): Promise<void> },
          executorFetch: () => fakeExecutor(newServer()),
          secret: TEST_KEK,
          dispatch: async () => undefined,
          github: { http, tokens: new InstallationTokens(http) },
          consoleUrl: CONSOLE,
        },
        { orgId: ORG, job: "cleanup-preview", applicationId: String(app.id), pullRequestId: 7, previewId: String(preview.id), closed: true },
      );
      expect(s.names[0]).toBe("github deployments inactive");
      expect(JSON.parse(s.answers[0]!)).toEqual(["status"]);
      expect(sent).toEqual([
        { method: "POST", url: "https://api.github.com/repos/acme/private/deployments/9001/statuses", body: { state: "inactive", description: "The pull request was closed.", log_url: await logUrl(db, uuid, deploymentUuid) } },
      ]);
      expect((await githubState(db, deploymentUuid))[0]!.github_deployment_state).toBe("inactive");
      for (const answer of [...run.answers, ...s.answers]) expectNoSecret("a step's answer", answer, null);
    });
  });

  it("a Docker Compose application with a deploy key: its file read on the server with the key, which the script removes", async () => {
    await fixture.inCase(async (db) => {
      await validatedServer(db);
      const { env, workflow } = envOf(true);
      const created = await apiOf(db, env)("POST", "/applications/private-deploy-key", { ...DEPLOY_KEY_APP, name: "compose-private", build_pack: "dockercompose", docker_compose_location: "/docker-compose.yaml", instant_deploy: true });
      expect(created.status).toBe(201);
      const uuid = created.body.uuid as string;
      const deploymentUuid = workflow.created[0]!.id;
      const server = newServer();
      const run = await runWorkflow(db, server, workflow.created[0]!.params);
      expect(run.result).toEqual({ thrown: null });
      // getGitRemoteStatus() and composeFileReadCommands() on the server: the SSH setup and the key, each removed on exit.
      const onServer = server.scripts.filter((script) => script.startsWith("trap 'rm -f /root/.ssh/coolify_git_") || script.includes("sh -c 'exec >&2 && trap"));
      expect(onServer.length).toBe(2);
      for (const script of onServer) {
        expect(script).toMatch(/trap '(?:\\'')?rm -f \/root\/\.ssh\/id_rsa_coolify_\w+ \/root\/\.ssh\/coolify_git_\w+\.config \/root\/\.ssh\/coolify_git_\w+\.known_hosts'(?:\\'')? EXIT/);
        expect(script).toContain("if ssh -F /dev/null -G -o StrictHostKeyChecking=accept-new localhost > /dev/null 2>&1; then");
      }
      expect([...server.running].sort()).toEqual([expect.stringMatching(new RegExp(`^db-${uuid}-`)), expect.stringMatching(new RegExp(`^web-${uuid}-`))]);
      expect((await rows(db, "SELECT docker_compose_raw FROM deploy.applications WHERE uuid = $1", [uuid]))[0]).toEqual({ docker_compose_raw: COMPOSE_FILE });
      expect(await rows(db, "SELECT status FROM deploy.application_deployment_queues WHERE deployment_uuid = $1", [deploymentUuid])).toEqual([{ status: "finished" }]);
      const keyBase64 = Buffer.from(DEPLOY_KEY_TEXT.trim(), "utf8").toString("base64");
      expectNoSecret("the stored deployment", await storedDeployment(db, deploymentUuid), keyBase64);
      for (const answer of run.answers) expectNoSecret("a step's answer", answer, keyBase64);
    });
  });

  it("a Docker Compose application through a GitHub App: LoadComposeFile reads the file with a token it asks for in its step", async () => {
    await fixture.inCase(async (db) => {
      await validatedServer(db);
      await rows(db, APP_SQL);
      const { env, workflow } = envOf(true);
      const http = github();
      const created = await apiOf(db, env, http.fetch)("POST", "/applications/private-github-app", { ...GITHUB_APP_APP, name: "compose-app", build_pack: "dockercompose", docker_compose_location: "/docker-compose.yaml" });
      expect(created.status).toBe(201);
      const uuid = created.body.uuid as string;
      const params = workflow.created[0]!.params as unknown as ApplicationJobParams;
      expect(params).toMatchObject({ orgId: ORG, job: "load-compose" });
      const server = newServer();
      const steps = stepsOf();
      const result = await runApplicationJob(steps.steps, { db: () => ({ ...db, dispose: async () => undefined }), executorFetch: () => fakeExecutor(server), secret: TEST_KEK, dispatch: async () => undefined, github: { http, tokens: new InstallationTokens(http) } }, params);
      expect(result).toEqual({ error: null });
      expect(server.scripts[0]).toBe(`git ls-remote -- 'https://x-access-token:${TOKEN}@github.com/acme/private'`);
      expect(server.scripts[1]).toContain(`export GIT_LFS_SKIP_SMUDGE=1 && git -c '\\''url.https://x-access-token:${TOKEN}@github.com/.insteadOf=https://github.com/'\\''`);
      expect((await rows(db, "SELECT docker_compose_raw FROM deploy.applications WHERE uuid = $1", [uuid]))[0]).toEqual({ docker_compose_raw: COMPOSE_FILE });
      expectNoSecret("the job's parameters", JSON.stringify(workflow.created), null);
      for (const answer of steps.answers) expectNoSecret("a step's answer", answer, null);
    });
  });

  it("a GitHub App whose installation token GitHub refuses: LoadComposeFile fails with Coolify's message, no token stored", async () => {
    await fixture.inCase(async (db) => {
      await validatedServer(db);
      await rows(db, APP_SQL);
      const { env, workflow } = envOf(true);
      await apiOf(db, env, github().fetch)("POST", "/applications/private-github-app", { ...GITHUB_APP_APP, name: "compose-app", build_pack: "dockercompose", docker_compose_location: "/docker-compose.yaml" });
      const refusing: SourceHttp = { fetch: async () => new Response(JSON.stringify({ message: "Not Found" }), { status: 404 }), sleep: async () => undefined };
      const server = newServer();
      const result = await runApplicationJob(stepsOf().steps, { db: () => ({ ...db, dispose: async () => undefined }), executorFetch: () => fakeExecutor(server), secret: TEST_KEK, dispatch: async () => undefined, github: { http: refusing, tokens: new InstallationTokens(refusing) } }, workflow.created[0]!.params as unknown as ApplicationJobParams);
      expect(result.error).toBe("Failed to read Git source. Please verify repository access and try again.\n\nReason: Failed to get installation token for RSA App with error: GitHub App installation 2003 was not found. Install the GitHub App again or update its installation ID.");
      expect(server.scripts).toEqual([]);
    });
  });
});

describe("an application built with Nixpacks, through the API and the Workflow (DP-139)", () => {
  // A Node application without a Dockerfile, as Coolify's default build pack builds it.
  const NIXPACKS_APP = { project_uuid: PROJECT, environment_name: "production", server_uuid: SERVER, name: "hello-node", git_repository: "https://github.com/acme/hello-node", git_branch: "main", build_pack: "nixpacks", ports_exposes: "3000" };

  it("is planned and built by Nixpacks in the helper, its Dockerfile built by Docker, and started behind Traefik", async () => {
    await fixture.inCase(async (db) => {
      await validatedServer(db);
      const { env, workflow } = envOf(true);
      const created = await apiOf(db, env)("POST", "/applications/public", { ...NIXPACKS_APP, instant_deploy: true });
      expect(created.status).toBe(201);
      const uuid = created.body.uuid as string;
      // The creating hook's NIXPACKS_NODE_VERSION, build-time only, for production and previews.
      expect(await rows(db, "SELECT \"key\", is_buildtime, is_runtime, is_preview FROM deploy.environment_variables WHERE resourceable_id = (SELECT id FROM deploy.applications WHERE uuid = $1) ORDER BY is_preview", [uuid])).toEqual([
        { key: "NIXPACKS_NODE_VERSION", is_buildtime: true, is_runtime: false, is_preview: false },
        { key: "NIXPACKS_NODE_VERSION", is_buildtime: true, is_runtime: false, is_preview: true },
      ]);
      const deploymentUuid = workflow.created[0]!.id;
      const server = newServer();
      const run = await runWorkflow(db, server, workflow.created[0]!.params);
      expect(run.result).toEqual({ thrown: null });
      const all = server.scripts.join("\n");
      const workdir = `/artifacts/${deploymentUuid}`;
      // generate_nixpacks_confs(): the plan with the build-time variables as --env, then the type.
      expect(all).toContain(`bash -c 'nixpacks plan -f json --env '\\''NIXPACKS_NODE_VERSION=22'\\'' --env '\\''COOLIFY_URL=http://${uuid}.${SERVER_IP}.sslip.io'\\''`);
      expect(all).toContain(`nixpacks detect ${workdir}`);
      // The plan written for the build, which writes .nixpacks/Dockerfile; Docker builds it with the commit's tag.
      expect(all).toMatch(/\| tee \/artifacts\/thegameplan\.json > \/dev\/null/);
      expect(all).toContain(`nixpacks build -c /artifacts/thegameplan.json --cache-key '\\''${uuid}'\\'' --no-error-without-start -n ${uuid}:${COMMIT} ${workdir} -o ${workdir}`);
      // The build runs as a script written into the helper (its content base64 in the command).
      const written = server.scripts.flatMap((script) => [...script.matchAll(/echo '\\''([A-Za-z0-9+/=]{16,})'\\'' \| base64 -d/g)].map((m) => base64Decode(m[1]!)));
      const build = [...server.scripts, ...written].find((script) => script.includes("docker build") && script.includes(`-f ${workdir}/.nixpacks/Dockerfile`));
      expect(build).toBeDefined();
      expect(build).toContain(`${uuid}:${COMMIT}`);
      expect(all).toContain("rm /artifacts/thegameplan.json");
      expect(server.running.size).toBe(1);
      const compose = composeOf(server, uuid);
      expect(compose).toContain(`image: '${uuid}:${COMMIT}'`);
      expect(compose).toContain("loadbalancer.server.port=3000");
      expect(compose).toContain(`Host(\`${uuid}.${SERVER_IP}.sslip.io\`) && PathPrefix(\`/\`)`);
      expect(await rows(db, "SELECT status FROM deploy.application_deployment_queues WHERE deployment_uuid = $1", [deploymentUuid])).toEqual([{ status: "finished" }]);
      const logs = ((await consoleOf(db, env)("GET", `${uuid}/deployments/${deploymentUuid}/logs`)).body.data as { logs: string }).logs;
      expect(logs).toContain("Generating nixpacks configuration with: nixpacks plan -f json");
      expect(logs).toContain("Found application type: node.");
      expect(logs).toContain("If you need further customization, please check the documentation of Nixpacks: https://nixpacks.com/docs/providers/node");
      expect(logs).toContain("Building docker image completed.");
    });
  });

  it("takes the install, build and start commands of the application into the plan", async () => {
    await fixture.inCase(async (db) => {
      await validatedServer(db);
      const { env, workflow } = envOf(true);
      const created = await apiOf(db, env)("POST", "/applications/public", { ...NIXPACKS_APP, install_command: "npm install", build_command: "npm run build", start_command: "node server.js", instant_deploy: true });
      expect(created.status).toBe(201);
      const server = newServer();
      expect((await runWorkflow(db, server, workflow.created[0]!.params)).result).toEqual({ thrown: null });
      const plan = server.scripts.find((script) => script.includes("nixpacks plan -f json"))!;
      expect(plan).toContain(`--build-cmd '\\''npm run build'\\'' --start-cmd '\\''node server.js'\\'' --install-cmd '\\''npm install'\\'' /artifacts/${workflow.created[0]!.id}'`);
    });
  });

  it("from a private repository with a deploy key: cloned with the key, then planned and built the same way", async () => {
    await fixture.inCase(async (db) => {
      await validatedServer(db);
      const { env, workflow } = envOf(true);
      const created = await apiOf(db, env)("POST", "/applications/private-deploy-key", { ...NIXPACKS_APP, git_repository: "git@github.com:acme/hello-node.git", private_key_uuid: "k2unusedprivatekey000002", instant_deploy: true });
      expect(created.status).toBe(201);
      const deploymentUuid = workflow.created[0]!.id;
      const server = newServer();
      expect((await runWorkflow(db, server, workflow.created[0]!.params)).result).toEqual({ thrown: null });
      const all = server.scripts.join("\n");
      expect(all).toContain(`-i /root/.ssh/id_rsa_coolify_${deploymentUuid} -o IdentitiesOnly=yes" git clone`);
      expect(all).toContain(`nixpacks build -c /artifacts/thegameplan.json`);
      expect(server.running.size).toBe(1);
      expect(await rows(db, "SELECT status FROM deploy.application_deployment_queues WHERE deployment_uuid = $1", [deploymentUuid])).toEqual([{ status: "finished" }]);
    });
  });

  it("a repository Nixpacks cannot detect fails the deployment with Coolify's message", async () => {
    await fixture.inCase(async (db) => {
      await validatedServer(db);
      const { env, workflow } = envOf(true);
      await apiOf(db, env)("POST", "/applications/public", { ...NIXPACKS_APP, instant_deploy: true });
      // `nixpacks detect` printed only blanks: no provider matched.
      const server = newServer({ match: "nixpacks detect", answer: { out: " " } });
      const run = await runWorkflow(db, server, workflow.created[0]!.params);
      expect(run.result).toEqual({ thrown: "App\\Exceptions\\DeploymentException: Nixpacks failed to detect the application type. Please check the documentation of Nixpacks: https://nixpacks.com/docs/providers" });
      expect(await rows(db, "SELECT status FROM deploy.application_deployment_queues WHERE deployment_uuid = $1", [workflow.created[0]!.id])).toEqual([{ status: "failed" }]);
    });
  });

  it("without the bindings (prod), its instant deploy answers 501 as before and stores nothing", async () => {
    await fixture.inCase(async (db) => {
      await validatedServer(db);
      const { env } = envOf(false);
      const before = await rows(db, "SELECT count(*)::int AS n FROM deploy.applications");
      expect((await apiOf(db, env)("POST", "/applications/public", { ...NIXPACKS_APP, instant_deploy: true })).status).toBe(501);
      expect(await rows(db, "SELECT count(*)::int AS n FROM deploy.applications")).toEqual(before);
    });
  });
});

describe("without SSH_SESSION and DEPLOYMENT_WORKFLOW (prod)", () => {
  it("the API's deploys answer 501 as before and store nothing", async () => {
    await fixture.inCase(async (db) => {
      await validatedServer(db);
      const { env } = envOf(false);
      const api = apiOf(db, env);
      const before = await rows(db, "SELECT count(*)::int AS n FROM deploy.applications");
      const instant = await api("POST", "/applications/dockerimage", { ...DOCKER_IMAGE_APP, instant_deploy: true });
      expect(instant.status).toBe(501);
      expect(await rows(db, "SELECT count(*)::int AS n FROM deploy.applications")).toEqual(before);
      const uuid = (await api("POST", "/applications/dockerimage", DOCKER_IMAGE_APP)).body.uuid as string;
      for (const [method, path] of [["POST", `/applications/${uuid}/start`], ["POST", `/applications/${uuid}/restart`], ["POST", `/deploy?uuid=${uuid}`]] as const) {
        const r = await api(method, path);
        expect([path, r.status]).toEqual([path, 501]);
      }
      expect(await rows(db, "SELECT count(*)::int AS n FROM deploy.application_deployment_queues WHERE application_name = 'whoami'")).toEqual([{ n: 0 }]);
    });
  });

  it("with SSH_SESSION but no Workflow, the API still answers 501", async () => {
    await fixture.inCase(async (db) => {
      await validatedServer(db);
      const { env } = envOf(false);
      const api = apiOf(db, { ...env, SSH_SESSION: {} as NonNullable<Env["SSH_SESSION"]> });
      const uuid = (await api("POST", "/applications/dockerimage", DOCKER_IMAGE_APP)).body.uuid as string;
      expect((await api("POST", `/applications/${uuid}/start`)).status).toBe(501);
    });
  });
});

describe("a Docker Compose deployment's log and status (DP-137)", () => {
  const COMPOSE_APP = { project_uuid: PROJECT, environment_name: "production", server_uuid: SERVER, name: "compose-demo", git_repository: "https://github.com/coollabsio/coolify-examples", git_branch: "main", build_pack: "dockercompose", docker_compose_location: "/docker-compose.yaml" };

  it("writes 200 lines of `docker compose up` output in a few writes, in order, and leaves the status of all its services", async () => {
    await fixture.inCase(async (db) => {
      await validatedServer(db);
      const { env, workflow } = envOf(true);
      const created = await apiOf(db, env)("POST", "/applications/public", { ...COMPOSE_APP, instant_deploy: true });
      const uuid = created.body.uuid as string;
      const deploymentUuid = workflow.created[0]!.id;
      const server = newServer();
      // A pull's progress: 200 lines, as Docker prints them.
      server.upOutput = Array.from({ length: 200 }, (_, i) => `${(i % 20).toString(16).padStart(12, "0")} Extracting ${i}B`);
      const writes = { log: 0 };
      const run = await runWorkflow(db, server, workflow.created[0]!.params as DeploymentWorkflowParams, [], writes);
      expect(run.result).toEqual({ thrown: null });

      const [row] = await rows(db, "SELECT logs FROM deploy.application_deployment_queues WHERE deployment_uuid = $1", [deploymentUuid]);
      const entries = JSON.parse(String(row!.logs)) as Array<{ output: string; order: number; hidden: boolean; command: string | null }>;
      // Every line, once and in its order; the orders 1…n.
      const pulled = entries.filter((e) => / Extracting \d+B$/.test(e.output));
      expect(pulled.map((e) => e.output)).toEqual(server.upOutput);
      expect(entries.map((e) => e.order)).toEqual(entries.map((_, i) => i + 1));
      // The `up` output is shown, after the hidden [CMD] entry of its command.
      expect(pulled.every((e) => e.hidden === false)).toBe(true);
      const first = entries.indexOf(pulled[0]!);
      expect(entries[first - 1]).toMatchObject({ hidden: true, output: expect.stringMatching(/^\[CMD\]: .* up -d/) });
      // One write a line before (DP-137: about two seconds each on stage); now a write per batch of 50, per command at
      // its cancellation check, and the step's last.
      expect(entries.length).toBeGreaterThan(210);
      // (215 entries over 46 commands and 7 steps: 16 writes.)
      expect(writes.log).toBeLessThanOrEqual(20);

      // GetContainersStatus: both services, found by their owner, aggregated per Compose service.
      expect(await rows(db, "SELECT status, container_present FROM deploy.applications WHERE uuid = $1", [uuid])).toEqual([{ status: "running:unknown", container_present: true }]);
      expect(server.scripts.some((s) => s.startsWith(`container_ids=$({ docker ps -a --filter 'label=coolify.applicationUuid=${uuid}' --format '{{.ID}}'; docker ps -a --filter 'label=coolify.applicationId' --filter 'label=com.docker.compose.project=${uuid}'`))).toBe(true);
    });
  });

  it("a 200-line batch is written in a bounded number of writes, and a timer writes what waits", async () => {
    const sink = { writes: [] as number[], appendLogs: async (_id: string | number, entries: unknown[]) => void sink.writes.push(entries.length), appendLogsAndReadStatus: async (_id: string | number, entries: unknown[]) => (sink.writes.push(entries.length), "in_progress") };
    const calls: string[] = [];
    const base = { status: async () => "in_progress", appendLog: async () => void calls.push("appendLog"), setStatus: async () => void calls.push(`setStatus after ${sink.writes.reduce((a, b) => a + b, 0)}`) } as unknown as DeploymentStore;
    const timers: Array<() => void> = [];
    const store = bufferedDeploymentStore(base, sink, { schedule: (fn) => (timers.push(fn), () => undefined) });
    const entry = (n: number) => ({ command: "docker pull", output: `line ${n}`, type: "stdout", timestamp: "t", hidden: true, batch: 1 });
    // The executor's 200 lines, through the session executor as the engine gets them.
    const lines = Array.from({ length: 200 }, (_, i) => ({ t: "out", line: `line ${i}` }));
    const fetcher: ExecutorFetch = async () => new Response([...lines, { t: "exit", code: 0 }].map((e) => JSON.stringify(e)).join("\n") + "\n");
    let n = 0;
    await sessionExecutor(fetcher, { host: "h", port: 22, user: "root", privateKey: "k", hostKey: "" }).run({ script: "docker pull x" }, () => store.appendLog(1, entry(n++), null));
    expect(sink.writes).toEqual([50, 50, 50, 50]);
    await store.appendLog(1, entry(n++), null);
    expect(sink.writes).toHaveLength(4);
    // The cancellation check writes what waits with its read; a timer writes what waits after it.
    expect(await store.status(1)).toBe("in_progress");
    expect(sink.writes).toEqual([50, 50, 50, 50, 1]);
    await store.appendLog(1, entry(n++), null);
    timers.at(-1)!();
    await store.flush();
    expect(sink.writes).toEqual([50, 50, 50, 50, 1, 1]);
    // Any other write comes after the lines before it.
    await store.appendLog(1, entry(n++), null);
    await store.setStatus(1, "finished");
    expect(calls).toEqual(["setStatus after 203"]);
  });
});

describe("GetContainersStatus of an application (DP-137)", () => {
  const UUID = "lu27zx8ayha3anp1ziftyxge";
  const container = (service: string, state: Record<string, unknown>, labels: Record<string, string> = {}) =>
    JSON.stringify({ Name: `/${service}-${UUID}-20261130T123328`, State: state, Labels: { "coolify.applicationUuid": UUID, "coolify.pullRequestId": "0", "com.docker.compose.service": service, ...labels }, RestartCount: 0 });
  const RUNNING = { Status: "running", Running: true };
  const COMPOSE = ["services:", "  api.test:", "    build: .", "  database-prod:", "    image: postgres:14-alpine", "  db:", "    image: nginx", "  migrate:", "    image: nginx", "    restart: 'no'", "  another-api:", "    image: nginx", "    exclude_from_hc: true"].join("\n");
  const app = { uuid: UUID, status: "exited:unhealthy", docker_compose_raw: COMPOSE };

  it("finds the containers of every service by their owner and aggregates them by service, the excluded left out", () => {
    expect(applicationContainersScript(UUID)).toBe(
      `container_ids=$({ docker ps -a --filter 'label=coolify.applicationUuid=${UUID}' --format '{{.ID}}'; docker ps -a --filter 'label=coolify.applicationId' --filter 'label=com.docker.compose.project=${UUID}' --format '{{.ID}}'; docker ps -a --filter 'label=coolify.applicationId' --filter 'name=${UUID}' --format '{{.ID}}'; } | sort -u); echo "server_containers=$(docker ps -aq | wc -l)"; if [ -n "$container_ids" ]; then docker inspect --format '{"Name":{{json .Name}},"State":{{json .State}},"Labels":{{json .Config.Labels}},"RestartCount":{{json .RestartCount}}}' $container_ids; fi`,
    );
    const four = ["server_containers=       5", container("api.test", RUNNING), container("database-prod", RUNNING), container("db", RUNNING), container("another-api", RUNNING)].join("\n");
    expect(applicationStatusChanges(four, app)).toEqual({ container_present: true, status: "running:unknown" });
    // An excluded service that exited, and a one-off container, do not count; a service that exited does.
    const excluded = [four, container("migrate", { Status: "exited" }), container("db", { Status: "exited" }, { "com.docker.compose.oneoff": "True" })].join("\n");
    expect(applicationStatusChanges(excluded, app)).toEqual({ container_present: true, status: "running:unknown" });
    expect(applicationStatusChanges([four, container("db", { Status: "exited" })].join("\n"), app)).toEqual({ container_present: true, status: "degraded:unhealthy" });
    // Only excluded services: their status, marked.
    expect(applicationStatusChanges(["server_containers=1", container("another-api", { ...RUNNING, Health: { Status: "healthy" } })].join("\n"), app)).toEqual({ container_present: true, status: "running:healthy:excluded" });
    // A restarting service stays restarting (preserveRestarting).
    expect(applicationStatusChanges(["server_containers=1", container("db", { Status: "restarting" })].join("\n"), app)).toEqual({ container_present: true, status: "restarting:unknown" });
  });

  it("owns a container from before the uuid label by its Compose project or name; not a preview's or another's", () => {
    const legacy = (labels: Record<string, string>) => JSON.stringify({ Name: "/x", State: RUNNING, Labels: { "coolify.applicationId": "7", "com.docker.compose.service": "web", ...labels } });
    expect(applicationStatusChanges(["server_containers=1", legacy({ "com.docker.compose.project": UUID })].join("\n"), app)).toEqual({ container_present: true, status: "running:unknown" });
    expect(applicationStatusChanges(["server_containers=1", legacy({ "com.docker.compose.service": `${UUID}-104512123456` })].join("\n"), app)?.status).toBe("running:unknown");
    expect(applicationStatusChanges(["server_containers=3", container("web", RUNNING, { "coolify.pullRequestId": "2" }), container("web", RUNNING, { "coolify.applicationUuid": "another" })].join("\n"), app)).toEqual({ container_present: false, restart_limit_reached: false });
  });

  it("without a container: exited; nothing when the server answered no container at all", () => {
    const running = { ...app, status: "running:unknown" };
    expect(applicationStatusChanges("server_containers=4", running)).toEqual({ status: "exited", container_present: false, restart_count: 0, last_restart_at: null, last_restart_type: null, restart_limit_reached: false });
    expect(applicationStatusChanges("server_containers=0", running)).toBeNull();
    const now = new Date("2026-11-30T12:00:00Z");
    expect(applicationStatusChanges("server_containers=4", { ...running, restart_count: 2, last_restart_at: "2026-11-30 11:59:50" }, now)).toEqual({ status: "degraded:unhealthy" });
  });
});

describe("the status a deployment leaves (ContainerStatusAggregator)", () => {
  it("is each container's state and health, aggregated as Coolify aggregates them", () => {
    expect(containerStatus({ Status: "running", Health: { Status: "healthy" } })).toBe("running:healthy");
    expect(containerStatus({ Status: "running" })).toBe("running:unknown");
    expect(containerStatus({ Status: "exited", Health: { Status: "unhealthy" } })).toBe("exited");
    expect(aggregateFromStrings([])).toBe("exited");
    expect(aggregateFromStrings(["running:healthy"])).toBe("running:healthy");
    expect(aggregateFromStrings(["running:healthy", "running:unhealthy"])).toBe("running:unhealthy");
    expect(aggregateFromStrings(["running:unknown", "exited"])).toBe("degraded:unhealthy");
    expect(aggregateFromStrings(["restarting:unknown"])).toBe("degraded:unhealthy");
    expect(aggregateFromStrings(["created:unknown"])).toBe("starting:unknown");
    expect(applicationStatusFrom('{"Status":"running","Health":{"Status":"starting"}}\nnot json\n')).toBe("running:starting");
    expect(applicationStatusFrom("")).toBe("exited");
  });
});
