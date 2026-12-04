// DP-129: the proxy — its default configuration (generateDefaultProxyConfiguration with traffic analytics), the start's
// commands, CheckProxy's port checks and ProxyPortParser, held to what Coolify's own PHP returns
// (fixtures/proxy/goldens.json); then the proxy started after a validation, the proxy page's start, restart, stop and
// status refresh, the API's restart and configuration, and the Workflow's proxy steps with their status transitions,
// over a fake SSH executor (the pattern of server-connection.test.ts) on the API fixture's rows. Without the
// SSH_SESSION binding — how prod runs — every route answers 501 and nothing changes.
import { validateServerPerStatement } from "@deploy-core-worker/servers/connection-sql";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { handleServers, serverContext, type ServerRunner } from "@deploy-core-worker/handlers/servers";
import { handleServerPages, SERVER_PAGE_MESSAGES, type ServerPagesRunner } from "@deploy-core-worker/handlers/server-pages";
import { handleApiV1, type ApiV1Runners } from "@deploy-core-worker/api-v1/handler";
import { SERVER_SETTINGS_API_MESSAGES } from "@deploy-core-worker/api-v1/server-settings";
import { proxyHostAddressesByPort, publishesOnlyUncheckedPorts } from "@deploy-core-worker/api-v1/proxy-configuration";
import type { Env } from "@deploy-core-worker/env";
import type { ExecutorFetch } from "@deploy-core-worker/executor";
import { md5 } from "@deploy-core-worker/helpers/docker";
import { base64Encode } from "@deploy-core-worker/deployments/php";
import { SERVER_CONNECTION_MESSAGES } from "@deploy-core-worker/servers/connection";
import { runInstallJob, type InstallSteps } from "@deploy-core-worker/servers/install";
import { sqlInstallJobOps, sqlProxyJobOps, type ServerInstallParams, type ServerWorkflowParams } from "@deploy-core-worker/servers/install-sql";
import {
  collectDockerNetworksByServer,
  extractCustomProxyCommands,
  generateDefaultProxyConfiguration,
  portCheckScript,
  runProxyJob,
  serviceNetworks,
  SERVER_PROXY_MESSAGES,
  startCommands,
  type NetworkSources,
  type ProxyAction,
  type ProxyServer,
} from "@deploy-core-worker/servers/proxy";
import type { ServerProxyParams } from "@deploy-core-worker/servers/proxy-sql";
import { runTraefikCheckJob } from "@deploy-core-worker/servers/traefik-check-job";
import { handleConfigSubpages } from "@deploy-core-worker/handlers/config-subpages";
import { maintenanceServersIfEnabled, syncAfterDelete, syncMaintenancePageIfEnabled } from "@deploy-core-worker/servers/maintenance-sync";
import { apiRows, withOrg } from "@saas/db/deploy";
import type { SqlExecutor, TransactionalSqlExecutor } from "@saas/db/hyperdrive";
import { API_V1_HEADERS } from "@saas/contracts/coolify-api";
import { fixtureDatabase, ORG_UUID, TEST_KEK, type FixtureDatabase } from "./api-v1-database.js";

// ── the goldens ─────────────────────────────────────────────────────────────

const dir = join(process.cwd(), "fixtures", "proxy");
interface GoldenCase {
  id: string;
  fn: string;
  server?: { proxy?: Record<string, unknown>; networks?: string[]; swarm?: boolean; swarmManager?: boolean; analytics?: boolean; user?: string; docker?: string; services?: Array<{ networks: string[]; running: boolean }>; composeApps?: Array<{ uuid: string; running: boolean }> };
  custom?: string[];
  args?: unknown[];
}
const CASES = (JSON.parse(readFileSync(join(dir, "cases.json"), "utf8")) as { cases: GoldenCase[] }).cases;
const GOLDENS = JSON.parse(readFileSync(join(dir, "goldens.json"), "utf8")) as Record<string, { ok: boolean; value: unknown; proxy: unknown }>;

function serverOf(c: GoldenCase["server"] = {}): ProxyServer {
  return {
    id: 1,
    uuid: "s",
    user: c.user ?? "root",
    proxy: { ...(c.proxy ?? {}) },
    functional: true,
    swarm: c.swarm ?? false,
    swarmManager: c.swarmManager ?? false,
    buildServer: false,
    cloudflareTunnel: false,
    trafficAnalytics: c.analytics ?? false,
    dockerVersion: c.docker ?? null,
    destinationNetworks: c.networks ?? [],
  };
}
const sourcesOf = (c: GoldenCase["server"] = {}): NetworkSources => ({ services: c.services ?? [], composeApplications: c.composeApps ?? [], composePreviews: [] });
/** PHP's empty array is JSON [] whether it was a list or a map. */
const php = (proxy: Record<string, unknown>) => (Object.keys(proxy).length === 0 ? [] : proxy);

describe("Coolify's proxy functions (goldens)", () => {
  it.each(CASES.map((c) => [c.id, c] as const))("%s", (id, c) => {
    const golden = GOLDENS[id]!;
    expect(golden.ok).toBe(true);
    const s = serverOf(c.server);
    let value: unknown;
    if (c.fn === "generateDefaultProxyConfiguration") value = generateDefaultProxyConfiguration(s, c.custom ?? []);
    else if (c.fn === "extractCustomProxyCommands") value = extractCustomProxyCommands(s, c.args![0] as string);
    else if (c.fn === "startCommands") value = startCommands(s, sourcesOf(c.server));
    else if (c.fn === "portCheckScript") value = portCheckScript(...(c.args as [number, string, string[] | null]));
    else if (c.fn === "hostAddressesByPort") value = Object.fromEntries(proxyHostAddressesByPort(c.args![0] as string));
    else if (c.fn === "publishesOnlyUncheckedPorts") value = publishesOnlyUncheckedPorts(c.args![0] as string);
    else throw new Error(c.fn);
    expect(value).toEqual(golden.value);
    // The server's proxy after the call (the user's access log flags remembered or restored).
    if (c.server) expect(php(s.proxy)).toEqual(golden.proxy);
  });

  it("a service's networks: its top-level networks, those its services name (a list's `default` too), and its uuid", () => {
    const compose = "services:\n  app:\n    image: nginx\n    networks:\n      - backend\n      - default\n  db:\n    image: postgres\n    networks:\n      shared:\n        aliases: [db]\nnetworks:\n  backend: {}\n";
    // A list's entries have numeric keys, so `default` is not skipped there (collectDockerNetworksByServer drops it).
    expect(serviceNetworks("svcuuid", compose)).toEqual(["backend", "default", "svcuuid"]);
    expect(serviceNetworks("svcuuid", "services:\n  app:\n    network_mode: host\n")).toEqual([]);
    expect(serviceNetworks("svcuuid", "services: [")).toEqual(["svcuuid"]);
    expect(serviceNetworks("svcuuid", null)).toEqual([]);
  });

  it("collectDockerNetworksByServer(): running resources for connecting, all for creating; coolify when none", () => {
    const s = serverOf({ networks: [] });
    expect(collectDockerNetworksByServer(s, sourcesOf())).toEqual({ networks: ["coolify"], allNetworks: ["coolify"] });
    expect(collectDockerNetworksByServer(serverOf({ networks: ["coolify"] }), { services: [{ networks: ["a"], running: false }], composeApplications: [{ uuid: "b", running: true }], composePreviews: [{ network: "b-3", running: true }, { network: "b-4", running: false }] })).toEqual({
      networks: ["coolify", "b", "b-3"],
      allNetworks: ["coolify", "a", "b", "b-3"],
    });
  });
});

// ── over the fake executor ──────────────────────────────────────────────────

const ORG = ORG_UUID[1]!;
const ORG_PUBLIC = "org_" + "0".repeat(31) + "a";
const SERVER = "s1parityserveruuid000001";
const KEY_A = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
const actor = { subjectId: "usr_" + "0".repeat(31) + "1", subjectType: "user" };
const OS_UBUNTU = 'PRETTY_NAME="Ubuntu 24.04.1 LTS"\nNAME="Ubuntu"\nID=ubuntu\nID_LIKE=debian';
const DEFAULT_CONFIG = (GOLDENS["config.traefik"]!.value as string).replace(/\n$/, "");

interface Answer {
  out?: string;
  err?: string;
  exit?: number;
}

/** The fake server: Ubuntu with Docker 27, its proxy container's state, and the ports something else listens on. */
interface FakeServer {
  answers: Record<string, Answer>;
  /** The proxy container's State.Status; null: no container. */
  container: string | null;
  /** Ports another process listens on. */
  busy: number[];
  /** Exit code of the commands that write the proxy's compose file. */
  writeExit?: number;
}

function fakeServer(over: Partial<FakeServer> = {}): FakeServer {
  return {
    container: null,
    busy: [],
    answers: {
      "ls /": { out: "bin" },
      "cat /etc/os-release": { out: OS_UBUNTU },
      "command -v git": { out: "/usr/bin/git" },
      "command -v curl": { out: "/usr/bin/curl" },
      "command -v jq": { out: "/usr/bin/jq" },
      "command -v docker": { out: "/usr/bin/docker" },
      "docker version": { out: "Client: Docker Engine - Community" },
      "docker compose version": { out: "Docker Compose version v2.29.7" },
      "docker version --format json": { out: JSON.stringify({ Client: { Version: "27.3.1" }, Server: { Version: "27.3.1" } }) },
      "docker compose version --short": { out: "2.29.7" },
    },
    ...over,
  };
}

/** apps/ssh-executor's POST /exec for the fake server; every batch is recorded. */
function fakeExecutor(server: FakeServer, batches: string[][]): ExecutorFetch {
  return async (path, init) => {
    // DP-209: the proxy's files once it runs (servers/proxy-files.ts) are uploaded.
    if (path === "/upload") {
      batches.push([`upload ${(JSON.parse(init.body) as { path: string }).path}`]);
      return new Response(JSON.stringify({ exit: 0 }), { headers: { "content-type": "application/json" } });
    }
    expect(path).toBe("/exec");
    const commands = (JSON.parse(init.body) as { commands: string[] }).commands;
    batches.push(commands);
    const command = commands.join("\n");
    let answer: Answer = server.answers[command] ?? { exit: 0 };
    if (command.startsWith("timeout -k 5s 20s docker inspect --format '{{json .}}' 'coolify-proxy'")) {
      answer = server.container === null ? { err: "Error: No such object: coolify-proxy", exit: 1 } : { out: JSON.stringify({ State: { Status: server.container } }) };
    } else if (command.includes("CONTAINER_ID=$(docker ps -a --filter name=coolify-proxy")) {
      const port = Number(/sport = ':(\d+)'/.exec(command)![1]);
      answer = { out: server.busy.includes(port) ? `port_conflict|tcp LISTEN 0 4096 0.0.0.0:${port} 0.0.0.0:*` : "port_free" };
    } else if (command.includes("docker compose -f /data/coolify/proxy/docker-compose.yml up -d --wait --remove-orphans")) {
      server.container = "running";
    } else if (command.includes("docker rm -f coolify-proxy 2>/dev/null || true") && command.startsWith("docker stop")) {
      server.container = null;
    } else if (command.includes("| base64 -d | tee /data/coolify/proxy//docker-compose.yml")) {
      answer = { exit: server.writeExit ?? 0, ...(server.writeExit ? { err: "tee: /data/coolify/proxy//docker-compose.yml: Permission denied" } : {}) };
    } else if (command.startsWith('echo "---PRETTY_NAME---"')) {
      answer = { out: "---PRETTY_NAME---\nUbuntu 24.04.1 LTS" };
    }
    const events: unknown[] = [{ t: "hostkey", key: KEY_A }];
    for (const line of (answer.out ?? "").split("\n").filter((l) => l !== "")) events.push({ t: "out", line });
    for (const line of (answer.err ?? "").split("\n").filter((l) => l !== "")) events.push({ t: "err", line });
    events.push({ t: "exit", code: answer.exit ?? 0 });
    return new Response(events.map((e) => JSON.stringify(e)).join("\n") + "\n");
  };
}

function binding(fetcher: ExecutorFetch): NonNullable<Env["SSH_SESSION"]> {
  return {
    idFromName: (name: string) => name,
    get: () => ({ fetch: async (request: Request) => fetcher(new URL(request.url).pathname, { method: "POST", body: await request.text(), headers: {} }) }),
  } as unknown as NonNullable<Env["SSH_SESSION"]>;
}

/** A fake SERVER_INSTALL_WORKFLOW: the instances it is asked to create. */
function workflow() {
  const created: Array<{ id: string; params: ServerWorkflowParams }> = [];
  return { created, binding: { create: async (o: { id: string; params: ServerWorkflowParams }) => void created.push(o) } as NonNullable<Env["SERVER_INSTALL_WORKFLOW"]> };
}

const json = (body: unknown) => new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
const answering = (body: unknown) => ({ fetch: async () => json(body) }) as unknown as Fetcher;

function envWith(server: FakeServer | null, batches: string[][], extra: Partial<Env> = {}): Env {
  return {
    ...extra,
    ENVIRONMENT: "test",
    DEPLOY_ENCRYPTION_KEY: TEST_KEK,
    DEPLOY_CONSOLE_URL: "http://localhost",
    PLATFORM_DB: { connectionString: "postgres://unused" } as Hyperdrive,
    MEMBERSHIP_WORKER: answering({ data: { memberships: [] } }),
    POLICY_WORKER: answering({ data: { decision: "allow", allow: true } }),
    ...(server ? { SSH_SESSION: binding(fakeExecutor(server, batches)) } : {}),
  } as Env;
}

let fixture: FixtureDatabase;
beforeAll(async () => {
  fixture = await fixtureDatabase();
}, 120_000);
afterAll(async () => fixture?.pg.close());

interface Body {
  data?: Record<string, unknown>;
  error?: { code: string; message: string };
}

const rows = async (db: TransactionalSqlExecutor, sql: string): Promise<Array<Record<string, unknown>>> => withOrg(db, ORG, async (tx: SqlExecutor) => (await tx.execute(sql)).rows as Array<Record<string, unknown>>);
const set = (db: TransactionalSqlExecutor, sql: string) => rows(db, sql);
const proxyRow = async (db: TransactionalSqlExecutor) => (await rows(db, "SELECT proxy FROM deploy.servers WHERE id = 1"))[0]!.proxy as Record<string, unknown>;

/** A validated server with a Traefik proxy and no services (its networks are its destination's: coolify). */
async function traefikServer(db: TransactionalSqlExecutor, proxy: Record<string, unknown> = {}) {
  await set(db, "UPDATE deploy.server_settings SET is_reachable = true, is_usable = true, force_disabled = false, docker_version = NULL WHERE server_id = 1");
  await withOrg(db, ORG, (tx) => tx.execute("UPDATE deploy.servers SET proxy = $1::json WHERE id = 1", [JSON.stringify({ type: "TRAEFIK", status: "exited", redirect_enabled: true, ...proxy })]));
  await set(db, "UPDATE deploy.services SET deleted_at = now() WHERE server_id = 1");
}

function consoleOf(db: TransactionalSqlExecutor, fake: FakeServer | null, extra: Partial<Env> = {}) {
  const batches: string[][] = [];
  const env = envWith(fake, batches, extra);
  const runner: ServerRunner = (e, orgId, fn) => withOrg(db, orgId, (tx) => fn(serverContext(tx, orgId, e)));
  const pagesRunner: ServerPagesRunner = (_e, orgId, fn) => withOrg(db, orgId, fn);
  const call = async (method: string, path: string, body?: unknown): Promise<{ status: number; body: Body }> => {
    const init: RequestInit = { method, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) };
    const segments = path.split("/").filter(Boolean);
    const req = new Request(`https://x/${path}`, init);
    const res = segments[1] === "proxy" ? await handleServerPages(env, "req_1", actor, ORG, segments[0]!, segments.slice(1), req, pagesRunner) : await handleServers(env, "req_1", actor, ORG, segments, req, runner);
    return { status: res.status, body: (await res.json()) as Body };
  };
  return { call, batches, env };
}

function apiOf(db: TransactionalSqlExecutor, fake: FakeServer | null, extra: Partial<Env> = {}) {
  const batches: string[][] = [];
  const env = envWith(fake, batches, extra);
  const runners: Partial<ApiV1Runners> = {
    sql: (_e, _o, fn) => withOrg(db, ORG, fn),
    validate: (e, o, id, flow, install) => validateServerPerStatement(e, o, id, flow, install, db),
    rows: (_e, _o, fn) => withOrg(db, ORG, (tx) => fn((table, where, params) => apiRows(tx, table, where ?? null, params ?? []))),
    allows: async () => true,
    org: async () => ({ id: ORG_PUBLIC, name: "Parity Team", createdAt: "2026-01-01T00:00:00.000Z" }),
  };
  const call = async (method: string, path: string, body?: unknown): Promise<{ status: number; body: Record<string, unknown> }> => {
    const headers = new Headers({ [API_V1_HEADERS.org]: ORG_PUBLIC, [API_V1_HEADERS.user]: `usr_${"1".padStart(32, "0")}`, [API_V1_HEADERS.abilities]: "root", [API_V1_HEADERS.canReadSensitive]: "1" });
    if (body !== undefined) headers.set("content-type", "application/json");
    const req = new Request(`https://deploy-core.internal/v1/internal/api-v1/${ORG_PUBLIC}${path}`, { method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    const res = await handleApiV1(req, env, "req_1", { subjectId: `usr_${"1".padStart(32, "0")}`, subjectType: "user" }, ORG, ORG_PUBLIC, path, runners);
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };
  return { call, batches };
}

/** The Workflow's steps run at once, their names recorded. */
function steps() {
  const names: string[] = [];
  const s: InstallSteps = {
    do: async (name, fn) => {
      names.push(name);
      return fn();
    },
    sleep: async () => undefined,
  };
  return { s, names };
}

const proxyJob = (db: TransactionalSqlExecutor, fake: FakeServer, batches: string[][], action: ProxyAction) => {
  const params: ServerProxyParams = { kind: "proxy", orgId: ORG, serverId: "1", action };
  const run = steps();
  return { run, done: runProxyJob(run.s, sqlProxyJobOps(db, { SSH_SESSION: binding(fakeExecutor(fake, batches)), DEPLOY_ENCRYPTION_KEY: TEST_KEK }, params), action) };
};

describe("the proxy after a validation (ValidateAndInstall → CheckProxy, StartProxy::dispatch)", () => {
  it("checks the container and the ports, writes the default configuration, ensures the networks, then dispatches the start", async () => {
    await fixture.inCase(async (db) => {
      await traefikServer(db);
      await set(db, "UPDATE deploy.server_settings SET is_reachable = false, is_usable = false WHERE server_id = 1");
      const wf = workflow();
      const t = consoleOf(db, fakeServer(), { SERVER_INSTALL_WORKFLOW: wf.binding });
      const r = await t.call("POST", `${SERVER}/validate`);
      expect([r.status, r.body.data]).toEqual([200, { message: SERVER_CONNECTION_MESSAGES.validatedProxyStarting }]);
      expect(wf.created).toEqual([{ id: expect.stringMatching(/^proxy-start-s1parityserveruuid000001-\d+$/), params: { kind: "proxy", orgId: ORG, serverId: "1", action: "start" } }]);
      const proxy = await proxyRow(db);
      // GetProxyConfiguration generated Coolify's default and SaveProxyConfiguration wrote it (the untrimmed dump).
      expect(proxy.last_saved_proxy_configuration).toBe(GOLDENS["config.traefik"]!.value);
      expect(proxy.last_saved_settings).toBe(md5(base64Encode(GOLDENS["config.traefik"]!.value as string)));
      const joined = t.batches.map((b) => b.join("\n"));
      expect(joined).toContain("timeout -k 5s 20s docker inspect --format '{{json .}}' 'coolify-proxy'");
      expect(joined.some((c) => c.startsWith("mkdir -p /data/coolify/proxy/\nif [ -f '/data/coolify/proxy//docker-compose.yml' ]; then"))).toBe(true);
      expect(t.batches).toContainEqual(["mkdir -p /data/coolify/proxy/", `echo '${base64Encode(GOLDENS["config.traefik"]!.value as string)}' | base64 -d | tee /data/coolify/proxy//docker-compose.yml > /dev/null`]);
      // One batch per published port, Coolify's script.
      for (const port of [80, 443, 8080]) expect(t.batches).toContainEqual([portCheckScript(port, "coolify-proxy", null)]);
      expect(t.batches).toContainEqual(["echo 'Ensuring network 'coolify' exists...'", expect.stringMatching(/^sh -c 'net='\\''coolify'\\''/)]);
    });
  });

  it("a port in use: the toast, then CheckProxy's error; nothing is started", async () => {
    await fixture.inCase(async (db) => {
      await traefikServer(db);
      const wf = workflow();
      const r = await consoleOf(db, fakeServer({ busy: [80] }), { SERVER_INSTALL_WORKFLOW: wf.binding }).call("POST", `${SERVER}/validate`);
      expect([r.status, r.body.data]).toEqual([200, { message: SERVER_CONNECTION_MESSAGES.validatedProxyStarting, proxyError: SERVER_PROXY_MESSAGES.portInUse(80) }]);
      expect(SERVER_PROXY_MESSAGES.portInUse(80)).toMatch(/^Port 80 is in use\.<br>You must stop the process using this port\./);
      expect(wf.created).toEqual([]);
    });
  });

  it("a proxy that already runs is only marked running; a custom proxy (NONE) is left alone", async () => {
    await fixture.inCase(async (db) => {
      await traefikServer(db);
      const wf = workflow();
      const r = await consoleOf(db, fakeServer({ container: "running" }), { SERVER_INSTALL_WORKFLOW: wf.binding }).call("POST", `${SERVER}/validate`);
      expect(r.body.data).toEqual({ message: SERVER_CONNECTION_MESSAGES.validatedProxyStarting });
      expect((await proxyRow(db)).status).toBe("running");
      await set(db, `UPDATE deploy.servers SET proxy = '{"type":"NONE"}'::json WHERE id = 1`);
      const none = await consoleOf(db, fakeServer(), { SERVER_INSTALL_WORKFLOW: wf.binding }).call("POST", `${SERVER}/validate`);
      expect(none.body.data).toEqual({ message: SERVER_CONNECTION_MESSAGES.validated });
      expect(wf.created).toEqual([]);
    });
  });

  it("the API's validate with install (the job): a port in use is the job's error", async () => {
    await fixture.inCase(async (db) => {
      await traefikServer(db);
      const wf = workflow();
      const api = apiOf(db, fakeServer({ busy: [443] }), { SERVER_INSTALL_WORKFLOW: wf.binding });
      expect((await api.call("POST", `/servers/${SERVER}/validate`, { install: true })).status).toBe(201);
      expect((await rows(db, "SELECT validation_logs, is_validating FROM deploy.servers WHERE id = 1"))[0]).toEqual({ validation_logs: "An error occurred during validation: " + SERVER_PROXY_MESSAGES.portInUse(443).replace(/'/g, "&#039;").replace(/</g, "&lt;").replace(/>/g, "&gt;"), is_validating: false });
      expect(wf.created).toEqual([]);
    });
  });

  it("the installation Workflow starts the proxy in its last steps once the validation passes", async () => {
    await fixture.inCase(async (db) => {
      await traefikServer(db);
      const fake = fakeServer();
      fake.answers["command -v jq"] = { exit: 1 };
      const batches: string[][] = [];
      const inner = fakeExecutor(fake, batches);
      const fetcher: ExecutorFetch = async (path, init) => {
        if ((JSON.parse(init.body) as { commands?: string[] }).commands?.[0] === "echo 'Installing Prerequisites...'") fake.answers["command -v jq"] = { out: "/usr/bin/jq" };
        return inner(path, init);
      };
      const run = steps();
      const job: ServerInstallParams = { orgId: ORG, serverId: "1", flow: "job", step: "prerequisites", tries: 0 };
      await runInstallJob(run.s, sqlInstallJobOps(db, { SSH_SESSION: binding(fetcher), DEPLOY_ENCRYPTION_KEY: TEST_KEK }, job), job);
      // DP-209: Traefik runs, so CheckTraefikVersionForServerJob follows ProxyStatusChanged.
      expect(run.names).toEqual(["install prerequisites 0", "validate 1", "finish", "prepare start", "start proxy", "proxy status", "traefik version"]);
      expect(await proxyRow(db)).toMatchObject({ status: "running", force_stop: false });
    });
  });
});

describe("the proxy's Workflow steps (StartProxy, RestartProxyJob, StopProxy, ProxyStatusChanged)", () => {
  it("start: starting, the configuration saved and applied, Coolify's commands, then the container's status", async () => {
    await fixture.inCase(async (db) => {
      await traefikServer(db, { force_stop: true });
      const fake = fakeServer();
      const batches: string[][] = [];
      // StartProxy::dispatch() leaves a proxy stopped on purpose alone.
      const stopped = proxyJob(db, fake, batches, "start");
      await stopped.done;
      expect(stopped.run.names).toEqual(["prepare start"]);
      expect(batches).toEqual([]);
      await set(db, `UPDATE deploy.servers SET proxy = proxy::jsonb - 'force_stop' || '{}'::jsonb WHERE id = 1`);
      const job = proxyJob(db, fake, batches, "start");
      await job.done;
      expect(job.run.names).toEqual(["prepare start", "start proxy", "proxy status", "traefik version"]);
      // The start's batch is Coolify's StartProxy::startCommands() for this server (golden start.traefik).
      expect(batches).toContainEqual(GOLDENS["start.traefik"]!.value);
      const proxy = await proxyRow(db);
      expect(proxy).toMatchObject({ status: "running", force_stop: false, last_saved_proxy_configuration: DEFAULT_CONFIG, certificates_restart_required: false });
      expect(proxy.last_applied_settings).toBe(md5(base64Encode(DEFAULT_CONFIG)));
      expect(proxy.last_saved_settings).toBe(proxy.last_applied_settings);
      // The trimmed configuration differs from the generated one: SaveProxyConfiguration kept a backup.
      expect(batches.some((b) => b.includes("mkdir -p /data/coolify/proxy//backups"))).toBe(true);
    });
  });

  it("stop: stopping, the containers removed, then exited and kept from starting (force_stop)", async () => {
    await fixture.inCase(async (db) => {
      await traefikServer(db, { status: "running" });
      const fake = fakeServer({ container: "running" });
      const batches: string[][] = [];
      const job = proxyJob(db, fake, batches, "stop");
      await job.done;
      expect(job.run.names).toEqual(["stop proxy", "proxy status"]);
      expect(batches[0]!.slice(0, 4)).toEqual(["docker stop --time=30 coolify-proxy 2>/dev/null || true", "docker rm -f coolify-proxy 2>/dev/null || true", "docker rm -f coolify-proxy-logrotate 2>/dev/null || true", "docker rm -f coolify-proxy-error-pages 2>/dev/null || true"]);
      expect(await proxyRow(db)).toMatchObject({ status: "exited", force_stop: true });
    });
  });

  it("restart: restarting with force_stop cleared, then running; a failure sets error, an invalid configuration does not", async () => {
    await fixture.inCase(async (db) => {
      await traefikServer(db, { status: "running", force_stop: true, last_saved_proxy_configuration: DEFAULT_CONFIG });
      const fake = fakeServer({ container: "running" });
      const batches: string[][] = [];
      const job = proxyJob(db, fake, batches, "restart");
      await job.done;
      expect(job.run.names).toEqual(["prepare restart", "start proxy", "proxy status", "traefik version"]);
      expect(await proxyRow(db)).toMatchObject({ status: "running", force_stop: false });
      // The configuration file cannot be written: RestartProxyJob's error status.
      const failing = proxyJob(db, fakeServer({ writeExit: 1 }), [], "restart");
      await failing.done;
      expect(failing.run.names).toEqual(["prepare restart"]);
      expect((await proxyRow(db)).status).toBe("error");
      // An invalid configuration (InvalidArgumentException) keeps the status.
      await withOrg(db, ORG, (tx) => tx.execute("UPDATE deploy.servers SET proxy = $1::json WHERE id = 1", [JSON.stringify({ type: "TRAEFIK", status: "running", last_saved_proxy_configuration: "services:\n  traefik:\n    ports:\n      - '99999:80'\n" })]));
      await proxyJob(db, fakeServer(), [], "restart").done;
      expect((await proxyRow(db)).status).toBe("running");
    });
  });
});

describe("the proxy page's actions (Navbar)", () => {
  it("start: CheckProxy, StartProxy (force) prepared here, its batch dispatched to the Workflow", async () => {
    await fixture.inCase(async (db) => {
      await traefikServer(db, { force_stop: true });
      const wf = workflow();
      const t = consoleOf(db, fakeServer(), { SERVER_INSTALL_WORKFLOW: wf.binding });
      const r = await t.call("POST", `${SERVER}/proxy/start`);
      expect([r.status, r.body.data]).toEqual([200, { message: SERVER_PAGE_MESSAGES.proxyStarting, proxy: { type: "TRAEFIK", status: "starting" } }]);
      expect(wf.created.map((c) => c.params)).toEqual([{ kind: "proxy", orgId: ORG, serverId: "1", action: "run" }]);
      // CheckProxy generated and saved the default (untrimmed), which StartProxy then applies.
      expect((await proxyRow(db)).last_applied_settings).toBe(md5(base64Encode(GOLDENS["config.traefik"]!.value as string)));
      // A port in use: Coolify's error, nothing dispatched.
      const busy = await consoleOf(db, fakeServer({ busy: [8080] }), { SERVER_INSTALL_WORKFLOW: wf.binding }).call("POST", `${SERVER}/proxy/start`);
      expect([busy.status, busy.body.error?.message]).toEqual([422, SERVER_PROXY_MESSAGES.portInUse(8080)]);
      expect(wf.created).toHaveLength(1);
    });
  });

  it("restart and stop are queued; the status refresh reads the container", async () => {
    await fixture.inCase(async (db) => {
      await traefikServer(db);
      const wf = workflow();
      const t = consoleOf(db, fakeServer({ container: "running" }), { SERVER_INSTALL_WORKFLOW: wf.binding });
      expect((await t.call("POST", `${SERVER}/proxy/restart`)).body.data).toEqual({ message: SERVER_PAGE_MESSAGES.proxyRestarting, proxy: { type: "TRAEFIK", status: "exited" } });
      expect((await t.call("POST", `${SERVER}/proxy/stop`)).body.data).toMatchObject({ message: SERVER_PAGE_MESSAGES.proxyStopping });
      expect(wf.created.map((c) => (c.params as ServerProxyParams).action)).toEqual(["restart", "stop"]);
      expect((await t.call("POST", `${SERVER}/proxy/check`)).body.data).toEqual({ proxy: { type: "TRAEFIK", status: "running" } });
    });
  });

  it("refuses a server without a proxy to manage; without the SSH executor (or the Workflow) answers 501 and changes nothing", async () => {
    await fixture.inCase(async (db) => {
      await traefikServer(db);
      const before = await proxyRow(db);
      for (const action of ["check", "start", "restart", "stop"]) {
        const r = await consoleOf(db, null).call("POST", `${SERVER}/proxy/${action}`);
        expect([r.status, r.body.error?.code]).toEqual([501, "unsupported"]);
      }
      expect((await consoleOf(db, null).call("POST", `${SERVER}/proxy/start`)).body.error?.message).toBe(SERVER_PAGE_MESSAGES.proxyStartUnavailable);
      // The SSH executor without the Workflow: the status refresh works, the start does not.
      expect((await consoleOf(db, fakeServer()).call("POST", `${SERVER}/proxy/start`)).status).toBe(501);
      expect(await proxyRow(db)).toEqual(before);
      expect((await consoleOf(db, fakeServer()).call("POST", `${SERVER}/proxy/check`)).status).toBe(200);
      await set(db, `UPDATE deploy.servers SET proxy = '{"type":"NONE"}'::json WHERE id = 1`);
      const none = await consoleOf(db, fakeServer()).call("POST", `${SERVER}/proxy/start`);
      expect([none.status, none.body.error?.message]).toEqual([422, SERVER_PAGE_MESSAGES.proxyNotSet]);
    });
  });

  it("the validation without the Workflow answers as before (the proxy is not started)", async () => {
    await fixture.inCase(async (db) => {
      await traefikServer(db);
      const r = await consoleOf(db, fakeServer()).call("POST", `${SERVER}/validate`);
      expect(r.body.data).toEqual({ message: "Server validated.", info: SERVER_CONNECTION_MESSAGES.proxyNotStarted });
    });
  });
});

describe("the API's proxy routes", () => {
  it("restart: queued with the Workflow (Coolify's answer), 501 without the SSH executor", async () => {
    await fixture.inCase(async (db) => {
      await traefikServer(db);
      const wf = workflow();
      expect(await apiOf(db, fakeServer(), { SERVER_INSTALL_WORKFLOW: wf.binding }).call("POST", `/servers/${SERVER}/proxy/restart`)).toEqual({ status: 200, body: { message: SERVER_PROXY_MESSAGES.restartQueued } });
      expect(wf.created.map((c) => c.params)).toEqual([{ kind: "proxy", orgId: ORG, serverId: "1", action: "restart" }]);
      expect(await apiOf(db, null, { SERVER_INSTALL_WORKFLOW: wf.binding }).call("POST", `/servers/${SERVER}/proxy/restart`)).toEqual({ status: 501, body: { message: SERVER_SETTINGS_API_MESSAGES.restartProxyUnavailable } });
    });
  });

  it("changing the proxy type (DP-150): saved, then StartProxy queued; 501 and nothing stored without the SSH executor", async () => {
    await fixture.inCase(async (db) => {
      await traefikServer(db, { last_saved_proxy_configuration: "old" });
      const wf = workflow();
      const settings = await apiOf(db, fakeServer(), { SERVER_INSTALL_WORKFLOW: wf.binding }).call("PATCH", `/servers/${SERVER}/proxy`, { proxy_type: "caddy" });
      expect(settings.status).toBe(200);
      expect(wf.created.map((c) => c.params)).toEqual([{ kind: "proxy", orgId: ORG, serverId: "1", action: "start" }]);
      expect(await proxyRow(db)).toMatchObject({ type: "CADDY", status: "exited", last_saved_proxy_configuration: null });
      const update = await apiOf(db, fakeServer(), { SERVER_INSTALL_WORKFLOW: wf.binding }).call("PATCH", `/servers/${SERVER}`, { proxy_type: "traefik" });
      expect(update.status).toBe(201);
      expect(wf.created.map((c) => (c.params as ServerProxyParams).action)).toEqual(["start", "start"]);
      expect((await proxyRow(db)).type).toBe("TRAEFIK");
      // NONE starts nothing.
      expect((await apiOf(db, fakeServer(), { SERVER_INSTALL_WORKFLOW: wf.binding }).call("PATCH", `/servers/${SERVER}/proxy`, { proxy_type: "none" })).status).toBe(200);
      expect(wf.created).toHaveLength(2);
      // Without the SSH executor (or the Workflow): refused before anything is stored.
      const before = await proxyRow(db);
      for (const env of [apiOf(db, null, { SERVER_INSTALL_WORKFLOW: wf.binding }), apiOf(db, fakeServer())]) {
        expect(await env.call("PATCH", `/servers/${SERVER}/proxy`, { proxy_type: "caddy" })).toEqual({ status: 501, body: { message: SERVER_SETTINGS_API_MESSAGES.startProxyUnavailable } });
      }
      expect(await proxyRow(db)).toEqual(before);
    });
  });

  it("the configuration: saved and written on the server", async () => {
    await fixture.inCase(async (db) => {
      await traefikServer(db);
      const api = apiOf(db, fakeServer());
      const r = await api.call("PUT", `/servers/${SERVER}/proxy/configuration`, { configuration: DEFAULT_CONFIG });
      expect(r.status).toBe(200);
      expect(r.body).toMatchObject({ proxy_type: "TRAEFIK", configuration: DEFAULT_CONFIG, message: "Proxy configuration saved." });
      expect(api.batches).toContainEqual(["mkdir -p /data/coolify/proxy/", `echo '${base64Encode(DEFAULT_CONFIG)}' | base64 -d | tee /data/coolify/proxy//docker-compose.yml > /dev/null`]);
    });
  });
});

// ── DP-209: the proxy once it runs, the dynamic configuration files, the API's redirect, maintenance ───────────

const TRAEFIK_VERSION_COMMAND = "timeout -k 5s 20s docker exec coolify-proxy traefik version 2>/dev/null | grep -oP 'Version:\\s+\\K\\d+\\.\\d+\\.\\d+'";
const TRAEFIK_IMAGE_COMMAND = "timeout -k 5s 20s docker inspect coolify-proxy --format '{{.Config.Image}}' 2>/dev/null";
const APP_UUID = "a1parityimageapp00000001";
const MAINTENANCE_CLEANUP = `mkdir -p /data/coolify/proxy/error-pages\nfind /data/coolify/proxy/error-pages -maxdepth 1 -name 'maintenance-*.html' ! -name 'maintenance-${APP_UUID}.html' -delete`;
const REDIRECT_WRITTEN = "| base64 -d | tee /data/coolify/proxy//dynamic/default_redirect_503.yaml > /dev/null";

describe("DP-233: a push's proxy restart (updateProxyStatus: CheckProxy, StartProxy, ContainerRestarted)", () => {
  const checkStart = (db: TransactionalSqlExecutor, fake: FakeServer, batches: string[][], notified: unknown[]) => {
    const run = steps();
    const ops = sqlProxyJobOps(db, { SSH_SESSION: binding(fakeExecutor(fake, batches)), DEPLOY_ENCRYPTION_KEY: TEST_KEK }, { kind: "proxy", orgId: ORG, serverId: "1", action: "check-start" }, undefined, async (orgId, name, server) =>
      void notified.push({ orgId, name, server: server.uuid }),
    );
    return { run, done: runProxyJob(run.s, ops, "check-start") };
  };

  it("starts a proxy CheckProxy finds missing, then tells the team", async () => {
    await fixture.inCase(async (db) => {
      await traefikServer(db);
      const batches: string[][] = [];
      const notified: unknown[] = [];
      const { run, done } = checkStart(db, fakeServer(), batches, notified);
      await done;
      expect(run.names.slice(0, 2)).toEqual(["check proxy", "start proxy"]);
      expect(run.names).toContain("proxy restarted");
      expect(notified).toEqual([{ orgId: ORG, name: "coolify-proxy", server: "s1parityserveruuid000001" }]);
    });
  });

  it("starts nothing, and tells no one, when the proxy runs or was stopped on purpose", async () => {
    await fixture.inCase(async (db) => {
      await traefikServer(db);
      const notified: unknown[] = [];
      const running = checkStart(db, fakeServer({ container: "running" }), [], notified);
      await running.done;
      expect(running.run.names).toEqual(["check proxy"]);
      await set(db, `UPDATE deploy.servers SET proxy = '{"type":"TRAEFIK","status":"exited","force_stop":true}' WHERE id = 1`);
      const stopped = checkStart(db, fakeServer(), [], notified);
      await stopped.done;
      expect(stopped.run.names).toEqual(["check proxy"]);
      expect(notified).toEqual([]);
    });
  });
});

describe("DP-209: the proxy once it runs", () => {
  it("the start's ProxyStatusChanged writes the default redirect, the maintenance pages and the dynamic configuration, then checks the Traefik version", async () => {
    await fixture.inCase(async (db) => {
      await traefikServer(db);
      await set(db, `UPDATE deploy.applications SET is_maintenance_enabled = true, fqdn = 'https://app.example.com' WHERE uuid = '${APP_UUID}'`);
      const fake = fakeServer();
      fake.answers[TRAEFIK_VERSION_COMMAND] = { out: "3.6.1" };
      fake.answers[TRAEFIK_IMAGE_COMMAND] = { out: "traefik:v3.6" };
      const batches: string[][] = [];
      const notified: unknown[] = [];
      const run = steps();
      const ops = sqlProxyJobOps(db, { SSH_SESSION: binding(fakeExecutor(fake, batches)), DEPLOY_ENCRYPTION_KEY: TEST_KEK }, { kind: "proxy", orgId: ORG, serverId: "1", action: "start" }, async (orgId, server) => void notified.push({ orgId, ...server }));
      await runProxyJob(run.s, ops, "start");
      expect(run.names).toEqual(["prepare start", "start proxy", "proxy status", "traefik version"]);
      const flat = batches.map((b) => b.join("\n"));
      // setupDefaultRedirect(): the error page container, then the catch-all.
      expect(flat).toContain("mkdir -p /data/coolify/proxy//dynamic\nrm -f /data/coolify/proxy//dynamic/default_redirect_404.yaml\nrm -f /data/coolify/proxy//dynamic/default_redirect_404.caddy");
      expect(flat.some((b) => b.endsWith(REDIRECT_WRITTEN))).toBe(true);
      // setupMaintenancePages(): the application's page and the Traefik routers.
      expect(flat).toContain(MAINTENANCE_CLEANUP);
      expect(flat.some((b) => b.includes(`/data/coolify/proxy/error-pages/maintenance-${APP_UUID}.html`))).toBe(true);
      expect(flat.some((b) => b.includes("/data/coolify/proxy//dynamic/coolify-maintenance.yaml"))).toBe(true);
      // setupDynamicProxyConfiguration(): not Coolify's own server.
      expect(flat).toContain("rm -f /data/coolify/proxy//dynamic/coolify.yaml");
      expect(await proxyRow(db)).toMatchObject({ status: "running", force_stop: false });
      const [row] = await rows(db, "SELECT detected_traefik_version, traefik_outdated_info FROM deploy.servers WHERE id = 1");
      expect(row).toMatchObject({ detected_traefik_version: "3.6.1", traefik_outdated_info: { current: "3.6.1", latest: "3.7.16", type: "minor_upgrade", upgrade_target: "v3.7" } });
      expect(notified).toEqual([{ orgId: ORG, uuid: SERVER, name: expect.any(String), outdatedInfo: expect.objectContaining({ type: "minor_upgrade", upgrade_target: "v3.7" }) }]);
    });
  });

  it("CheckTraefikVersionJob: stale info of a server without Traefik cleared, then each reachable Traefik server checked", async () => {
    await fixture.inCase(async (db) => {
      await traefikServer(db, { status: "running" });
      await set(db, `UPDATE deploy.servers SET detected_traefik_version = '3.1.0', traefik_outdated_info = '{"type":"patch_update"}', proxy = '{"type":"CADDY"}' WHERE id <> 1`);
      const fake = fakeServer({ container: "running" });
      fake.answers[TRAEFIK_VERSION_COMMAND] = { out: "3.7.16" };
      fake.answers[TRAEFIK_IMAGE_COMMAND] = { out: "traefik:v3.7" };
      const batches: string[][] = [];
      const names: string[] = [];
      const deps = {
        db: () => Object.assign(Object.create(db) as TransactionalSqlExecutor, { dispose: async () => undefined }),
        env: { SSH_SESSION: binding(fakeExecutor(fake, batches)), DEPLOY_ENCRYPTION_KEY: TEST_KEK },
        notify: async () => undefined,
      };
      const summary = await runTraefikCheckJob({ do: async (name, fn) => (names.push(name), fn()) }, deps);
      expect(summary).toEqual({ checked: 1, failed: 0 });
      expect(names).toEqual(["servers", "server 1"]);
      const after = await withOrg(db, ORG, async (tx) => (await tx.execute("SELECT id::text AS id, detected_traefik_version, traefik_outdated_info FROM deploy.servers ORDER BY id")).rows as Array<Record<string, unknown>>);
      expect(after.find((r) => r.id === "1")).toEqual({ id: "1", detected_traefik_version: "3.7.16", traefik_outdated_info: null });
      for (const r of after.filter((x) => x.id !== "1")) expect([r.detected_traefik_version, r.traefik_outdated_info]).toEqual([null, null]);
    });
  });
});

describe("DP-209: the proxy page's dynamic configurations", () => {
  it("load, save and delete over SSH; 501 without the SSH executor", async () => {
    await fixture.inCase(async (db) => {
      await traefikServer(db, { status: "running" });
      const fake = fakeServer();
      fake.answers["mkdir -p /data/coolify/proxy//dynamic && ls -1 /data/coolify/proxy//dynamic | head -n 101"] = { out: "my.yaml\ncoolify.yaml" };
      fake.answers["head -c 1048577 '/data/coolify/proxy//dynamic/my.yaml'"] = { out: "a: 1" };
      fake.answers["test -f '/data/coolify/proxy//dynamic/new.yaml' && echo 1 || echo 0"] = { out: "0" };
      const t = consoleOf(db, fake);
      const loaded = await t.call("POST", `${SERVER}/proxy/dynamic`);
      expect(loaded.status).toBe(200);
      expect(loaded.body.data).toMatchObject({
        files: [
          { key: "coolify|yaml", name: "coolify.yaml", content: "" },
          { key: "my|yaml", name: "my.yaml", content: "a: 1" },
        ],
        message: "Dynamic configurations loaded.",
        canUpdate: true,
      });
      const saved = await t.call("POST", `${SERVER}/proxy/dynamic/save`, { fileName: "new", value: "b: [1]", newFile: true });
      expect([saved.status, saved.body.data]).toEqual([200, { message: "Dynamic configuration saved.", fileName: "new.yaml", value: "b:\n  - 1\n" }]);
      expect(t.batches).toContainEqual([`echo '${base64Encode("b:\n  - 1\n")}' | base64 -d | tee '/data/coolify/proxy//dynamic/new.yaml' > /dev/null`]);
      const reserved = await t.call("POST", `${SERVER}/proxy/dynamic/save`, { fileName: "coolify", value: "a: 1", newFile: true });
      expect([reserved.status, reserved.body.error?.message]).toEqual([422, "File name is reserved."]);
      const deleted = await t.call("POST", `${SERVER}/proxy/dynamic/delete`, { fileName: "my|yaml" });
      expect([deleted.status, deleted.body.data]).toEqual([200, { message: "File deleted." }]);
      expect(t.batches).toContainEqual(["rm -f '/data/coolify/proxy//dynamic/my.yaml'"]);
      const none = consoleOf(db, null);
      expect((await none.call("POST", `${SERVER}/proxy/dynamic`)).status).toBe(501);
      expect((await none.call("POST", `${SERVER}/proxy/dynamic/save`, { fileName: "x", value: "a: 1", newFile: true })).status).toBe(501);
    });
  });
});

describe("DP-209: the API's redirect and the maintenance page over SSH", () => {
  it("PATCH …/proxy with a redirect URL on a functional server: saved, then setupDefaultRedirect() on the server", async () => {
    await fixture.inCase(async (db) => {
      await traefikServer(db, { status: "running" });
      const api = apiOf(db, fakeServer());
      const r = await api.call("PATCH", `/servers/${SERVER}/proxy`, { redirect_url: "https://example.com" });
      expect(r.status).toBe(200);
      expect((await proxyRow(db)).redirect_url).toBe("https://example.com");
      const flat = api.batches.map((b) => b.join("\n"));
      expect(flat).toContain("docker rm -f coolify-proxy-error-pages >/dev/null 2>&1 || true");
      expect(flat.some((b) => b.endsWith(REDIRECT_WRITTEN))).toBe(true);
    });
  });

  it("turning maintenance mode on writes the proxy's maintenance files on the functional server", async () => {
    await fixture.inCase(async (db) => {
      await traefikServer(db, { status: "running" });
      await set(db, `UPDATE deploy.applications SET fqdn = 'https://app.example.com' WHERE uuid = '${APP_UUID}'`);
      const batches: string[][] = [];
      const env = envWith(fakeServer(), batches);
      const res = await handleConfigSubpages(env, "req_1", actor, ORG, "application", [APP_UUID, "maintenance"], new Request("https://x/", { method: "PATCH", body: JSON.stringify({ action: "toggle" }) }), (_e, orgId, fn) => withOrg(db, orgId, fn));
      expect(res.status).toBe(200);
      expect(((await res.json()) as Body).data).toMatchObject({ message: "Maintenance mode enabled." });
      const flat = batches.map((b) => b.join("\n"));
      expect(flat).toContain(MAINTENANCE_CLEANUP);
      expect(flat.some((b) => b.includes("/data/coolify/proxy//dynamic/coolify-maintenance.yaml"))).toBe(true);
    });
  });
});

describe("DP-226: syncMaintenancePage() after a deployment, a service start and a resource's deletion", () => {
  const appId = async (db: TransactionalSqlExecutor) => (await rows(db, `SELECT id FROM deploy.applications WHERE uuid = '${APP_UUID}'`))[0]!.id as string | number;

  it("an application in maintenance mode gets its routes on its functional server; one that is not, nothing", async () => {
    await fixture.inCase(async (db) => {
      await traefikServer(db, { status: "running" });
      await set(db, `UPDATE deploy.applications SET fqdn = 'https://app.example.com' WHERE uuid = '${APP_UUID}'`);
      const id = await appId(db);
      const batches: string[][] = [];
      const fetcherOf = () => fakeExecutor(fakeServer(), batches);
      expect(await withOrg(db, ORG, (tx) => syncMaintenancePageIfEnabled(tx, ORG, TEST_KEK, fetcherOf, "application", id))).toBeNull();
      expect(batches).toEqual([]);
      await set(db, `UPDATE deploy.applications SET is_maintenance_enabled = true WHERE uuid = '${APP_UUID}'`);
      expect(await withOrg(db, ORG, (tx) => syncMaintenancePageIfEnabled(tx, ORG, TEST_KEK, fetcherOf, "application", id))).toBeNull();
      const flat = batches.map((b) => b.join("\n"));
      expect(flat).toContain(MAINTENANCE_CLEANUP);
      expect(flat.some((b) => b.includes(`/data/coolify/proxy/error-pages/maintenance-${APP_UUID}.html`))).toBe(true);
      expect(flat.some((b) => b.includes("/data/coolify/proxy//dynamic/coolify-maintenance.yaml"))).toBe(true);
      // A server that is not functional is skipped, as Coolify's loop skips it.
      batches.length = 0;
      await set(db, "UPDATE deploy.server_settings SET is_reachable = false WHERE server_id = 1");
      expect(await withOrg(db, ORG, (tx) => syncMaintenancePageIfEnabled(tx, ORG, TEST_KEK, fetcherOf, "application", id))).toBeNull();
      expect(batches).toEqual([]);
    });
  });

  it("a failure is answered, not thrown (Coolify only logs it)", async () => {
    await fixture.inCase(async (db) => {
      await traefikServer(db, { status: "running" });
      await set(db, `UPDATE deploy.applications SET is_maintenance_enabled = true, fqdn = 'https://app.example.com' WHERE uuid = '${APP_UUID}'`);
      const id = await appId(db);
      const failing: ExecutorFetch = async () => new Response(JSON.stringify({ t: "error", code: 255, message: "ssh: connect to host 10.0.0.5 port 22: Connection refused" }) + "\n");
      const answer = await withOrg(db, ORG, (tx) => syncMaintenancePageIfEnabled(tx, ORG, TEST_KEK, () => failing, "application", id));
      expect(typeof answer).toBe("string");
    });
  });

  it("a deleted application's route goes: the servers are read before the rows go, the routes synced after", async () => {
    await fixture.inCase(async (db) => {
      await traefikServer(db, { status: "running" });
      await set(db, `UPDATE deploy.applications SET is_maintenance_enabled = true, fqdn = 'https://app.example.com' WHERE uuid = '${APP_UUID}'`);
      const id = await appId(db);
      const servers = await withOrg(db, ORG, (tx) => maintenanceServersIfEnabled(tx, "application", id));
      expect(servers?.map((s) => String(s.id))).toEqual(["1"]);
      // Soft-deleted while DeleteResourceJob runs: still read, as the job holds the model it was given.
      await set(db, `UPDATE deploy.applications SET deleted_at = now() WHERE uuid = '${APP_UUID}'`);
      expect((await withOrg(db, ORG, (tx) => maintenanceServersIfEnabled(tx, "application", id)))?.length).toBe(1);
      const batches: string[][] = [];
      const deps = { db: () => Object.assign(Object.create(db) as TransactionalSqlExecutor, { dispose: async () => undefined }), secret: TEST_KEK, executorFetch: () => fakeExecutor(fakeServer(), batches) };
      await syncAfterDelete(deps, ORG, servers);
      const flat = batches.map((b) => b.join("\n"));
      // No page is kept any more, and the Traefik routers' file goes.
      expect(flat).toContain("mkdir -p /data/coolify/proxy/error-pages\nfind /data/coolify/proxy/error-pages -maxdepth 1 -name 'maintenance-*.html' -delete");
      expect(flat).toContain("rm -f /data/coolify/proxy//dynamic/coolify-maintenance.yaml");
      // Nothing to do without servers.
      batches.length = 0;
      await syncAfterDelete(deps, ORG, null);
      expect(batches).toEqual([]);
    });
  });
});
