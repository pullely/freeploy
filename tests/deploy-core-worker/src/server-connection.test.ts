// DP-126: Check connection (PrivateKey/Show::checkConnection → Server::validateConnection), Validate server
// (Show::validateServer → ValidateAndInstall), Refresh server details (Show::refreshServerMetadata →
// gatherServerMetadata), the connection check of a new private key (PrivateKey/Show::setPrivateKey) and the API's
// validation (POST /api/v1/servers/{uuid}/validate, instant_validate on create and update), over the SSH executor.
// The rows are the API fixture's (api-v1-database.ts: PGlite at the head schema), the server is a fake executor
// (an ExecutorFetch behind a fake SSH_SESSION binding) that answers each command of a batch as a case says, and
// every case is rolled back. Without the binding — how prod runs — every route answers the 501 it answered before.
import { handleServers, serverContext, type ServerRunner } from "@deploy-core-worker/handlers/servers";
import { handleApiV1, type ApiV1Runners } from "@deploy-core-worker/api-v1/handler";
import type { Env } from "@deploy-core-worker/env";
import { HOST_KEY_CHANGED_MESSAGE, type ExecutorFetch } from "@deploy-core-worker/executor";
import { SERVER_CONNECTION_MESSAGES, SILENT_SERVER_HINT, supportedOsFromOsRelease } from "@deploy-core-worker/servers/connection";
import { SERVER_SERVICE_MESSAGES } from "@deploy-core-worker/servers/service";
import { SERVERS_API_MESSAGES } from "@deploy-core-worker/api-v1/servers";
import { SERVER_UPDATE_MESSAGES } from "@deploy-core-worker/api-v1/servers-update";
import { SERVER_VALIDATION_LIMITS, validationThrottledMessage } from "@deploy-core-worker/servers/validation-limit";
import { installDockerCommands, installPrerequisitesCommands, runInstallJob, SERVER_INSTALL_MESSAGES, type InstallSteps } from "@deploy-core-worker/servers/install";
import { sqlInstallJobOps, type ServerInstallParams } from "@deploy-core-worker/servers/install-sql";
import { perStatement, validateServerPerStatement } from "@deploy-core-worker/servers/connection-sql";
import { apiRows, withOrg } from "@saas/db/deploy";
import type { SqlExecutor, TransactionalSqlExecutor } from "@saas/db/hyperdrive";
import { API_V1_HEADERS } from "@saas/contracts/coolify-api";
import { fixtureDatabase, ORG_UUID, TEST_KEK, type FixtureDatabase } from "./api-v1-database.js";

const ORG = ORG_UUID[1]!;
const ORG_PUBLIC = "org_" + "0".repeat(31) + "a";
const SERVER = "s1parityserveruuid000001";
const OTHER_KEY = "k2unusedprivatekey000002";
const KEY_A = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
const KEY_B = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB";
const BASE = `https://x/v1/organizations/${ORG_PUBLIC}/deploy/servers`;
const actor = { subjectId: "usr_" + "0".repeat(31) + "1", subjectType: "user" };

const OS_UBUNTU = 'PRETTY_NAME="Ubuntu 24.04.1 LTS"\nNAME="Ubuntu"\nID=ubuntu\nID_LIKE=debian';
const DOCKER_JSON = (version: string) => JSON.stringify({ Client: { Version: version }, Server: { Version: version } });
const METADATA_OUTPUT = [
  "---PRETTY_NAME---",
  "Ubuntu 24.04.1 LTS",
  "---ARCH---",
  "x86_64",
  "---KERNEL---",
  "6.8.0-45-generic",
  "---CPUS---",
  "4",
  "---MEMORY---",
  "8331264000",
  "---UPTIME_SINCE---",
  "2026-11-01 10:00:00",
  "---DOCKER---",
  "27.3.1",
  "---COMPOSE---",
  "2.29.7",
  "---GPUS---",
  "---NVIDIA_TOOLKIT---",
].join("\n");

/** One command's answer: its stdout, stderr and exit code. */
interface Answer {
  out?: string;
  err?: string;
  exit?: number;
  /** DP-291: the connection breaks on this command (the executor's error event, e.g. a timed-out handshake). */
  broken?: string;
}

interface Server {
  /** The host key the server presents. */
  hostKey: string;
  /** A connection that never gets as far as the host key (no route, refused). */
  unreachable?: string;
  /** Which private keys the server accepts (by their text); all when absent. */
  accepts?: (privateKey: string) => boolean;
  /** The answers per command; anything else exits 127 ("command not found"). */
  answers: Record<string, Answer>;
  /** Called as each batch runs (DP-290: what the database holds meanwhile). */
  during?: () => void;
}

interface Call {
  commands: string[];
  hostKey: string;
  privateKey: string;
}

/** A healthy Ubuntu server with Docker 27. */
function healthy(over: Partial<Server> = {}, answers: Record<string, Answer> = {}): Server {
  return {
    hostKey: KEY_A,
    answers: {
      "ls /": { out: "bin\nboot\netc" },
      "cat /etc/os-release": { out: OS_UBUNTU },
      "command -v git": { out: "/usr/bin/git" },
      "command -v curl": { out: "/usr/bin/curl" },
      "command -v jq": { out: "/usr/bin/jq" },
      "command -v docker": { out: "/usr/bin/docker" },
      "docker version": { out: "Client: Docker Engine - Community" },
      "docker compose version": { out: "Docker Compose version v2.29.7" },
      "docker version --format json": { out: DOCKER_JSON("27.3.1") },
      "docker compose version --short": { out: "2.29.7" },
      ...answers,
    },
    ...over,
  };
}

/** The executor as apps/ssh-executor answers (README: POST /exec, NDJSON), for one fake server. */
function fakeExecutor(server: Server, calls: Call[]): ExecutorFetch {
  return async (path, init) => {
    expect(path).toBe("/exec");
    const req = JSON.parse(init.body) as { conn: { hostKey: string; privateKey: string }; commands: string[] };
    calls.push({ commands: req.commands, hostKey: req.conn.hostKey, privateKey: req.conn.privateKey });
    server.during?.();
    const events: unknown[] = [];
    if (server.unreachable) events.push({ t: "error", code: 255, message: server.unreachable });
    else {
      events.push({ t: "hostkey", key: server.hostKey });
      if (req.conn.hostKey && req.conn.hostKey !== server.hostKey) events.push({ t: "error", code: 255, message: HOST_KEY_CHANGED_MESSAGE });
      else if (server.accepts && !server.accepts(req.conn.privateKey)) events.push({ t: "error", code: 255, message: "ssh: handshake failed: ssh: unable to authenticate, attempted methods [none publickey]" });
      else {
        const command = req.commands.join("\n");
        const answer: Answer = server.answers[command] ?? (command.startsWith("sh -c 'net=") ? { exit: 0 } : command.startsWith('echo "---PRETTY_NAME---"') ? { out: METADATA_OUTPUT } : { err: `bash: ${command.split(" ")[0]}: command not found`, exit: 127 });
        if (answer.broken) {
          events.push({ t: "error", code: 255, message: answer.broken });
          return new Response(events.map((e) => JSON.stringify(e)).join("\n") + "\n", { status: 200, headers: { "content-type": "application/x-ndjson" } });
        }
        for (const line of (answer.out ?? "").split("\n").filter((l) => l !== "")) events.push({ t: "out", line });
        for (const line of (answer.err ?? "").split("\n").filter((l) => l !== "")) events.push({ t: "err", line });
        events.push({ t: "exit", code: answer.exit ?? 0 });
      }
    }
    return new Response(events.map((e) => JSON.stringify(e)).join("\n") + "\n", { status: 200, headers: { "content-type": "application/x-ndjson" } });
  };
}

/** A fake SSH_SESSION binding: every server's session is the fake executor. */
function binding(fetcher: ExecutorFetch): NonNullable<Env["SSH_SESSION"]> {
  return {
    idFromName: (name: string) => name,
    get: () => ({ fetch: async (request: Request) => fetcher(new URL(request.url).pathname, { method: "POST", body: await request.text(), headers: {} }) }),
  } as unknown as NonNullable<Env["SSH_SESSION"]>;
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const answering = (body: unknown) => ({ fetch: async () => json(body) }) as unknown as Fetcher;

function envWith(server: Server | null, calls: Call[], extra: Partial<Env> = {}): Env {
  return {
    ...extra,
    ENVIRONMENT: "test",
    DEPLOY_ENCRYPTION_KEY: TEST_KEK,
    DEPLOY_CONSOLE_URL: "http://localhost",
    PLATFORM_DB: { connectionString: "postgres://unused" } as Hyperdrive,
    MEMBERSHIP_WORKER: answering({ data: { memberships: [] } }),
    POLICY_WORKER: answering({ data: { decision: "allow", allow: true } }),
    ...(server ? { SSH_SESSION: binding(fakeExecutor(server, calls)) } : {}),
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
const settings = async (db: TransactionalSqlExecutor) =>
  (await rows(db, "SELECT is_reachable, is_usable, force_disabled, ssh_host_key, ssh_host_key_source, ssh_host_key_pending, docker_version, compose_version FROM deploy.server_settings WHERE server_id = 1"))[0]!;
const server = async (db: TransactionalSqlExecutor) => (await rows(db, "SELECT validation_logs, is_validating, server_metadata, private_key_id FROM deploy.servers WHERE id = 1"))[0]!;
const set = (db: TransactionalSqlExecutor, sql: string) => rows(db, sql);

/** DP-290: the database with a count of the transactions open on it. */
function tracked(db: TransactionalSqlExecutor): { db: TransactionalSqlExecutor; open: () => number } {
  let open = 0;
  const wrapped = {
    execute: (sql: string, params?: unknown[]) => db.execute(sql, params),
    transaction: async <T>(fn: (tx: SqlExecutor) => Promise<T>) => {
      open += 1;
      try {
        return await db.transaction(fn);
      } finally {
        open -= 1;
      }
    },
  } as unknown as TransactionalSqlExecutor;
  return { db: wrapped, open: () => open };
}

/** The console's handler on the fixture's rows, with the fake server (or, with null, without the binding). */
function consoleOf(db: TransactionalSqlExecutor, fake: Server | null, extra: Partial<Env> = {}) {
  const calls: Call[] = [];
  const env = envWith(fake, calls, extra);
  // As runServersInOrg: one transaction, or (DP-290) every statement its own.
  const runner: ServerRunner = (e, orgId, fn, opts) => (opts?.perStatement ? fn(serverContext(perStatement(db, orgId), orgId, e)) : withOrg(db, orgId, (tx) => fn(serverContext(tx, orgId, e))));
  const call = async (method: string, path: string, body?: unknown): Promise<{ status: number; body: Body }> => {
    const init: RequestInit = { method, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) };
    const res = await handleServers(env, "req_1", actor, ORG, path.split("/").filter(Boolean), new Request(`${BASE}/${path}`, init), runner);
    return { status: res.status, body: (await res.json()) as Body };
  };
  return { call, calls, commands: () => calls.map((c) => c.commands.join("\n")) };
}

/** The API's handler on the fixture's rows (a root token of the fixture's owner), with the fake server or without the binding. */
function apiOf(db: TransactionalSqlExecutor, fake: Server | null, extra: Partial<Env> = {}) {
  const calls: Call[] = [];
  const env = envWith(fake, calls, extra);
  const runners: Partial<ApiV1Runners> = {
    sql: (_e, _o, fn) => withOrg(db, ORG, fn),
    validate: (e, o, id, flow, install) => validateServerPerStatement(e, o, id, flow, install, db),
    rows: (_e, _o, fn) => withOrg(db, ORG, (tx) => fn((table, where, params) => apiRows(tx, table, where ?? null, params ?? []))),
    allows: async () => true,
    org: async () => ({ id: ORG_PUBLIC, name: "Parity Team", createdAt: "2026-01-01T00:00:00.000Z" }),
  };
  const raw = async (method: string, path: string, body?: unknown): Promise<Response> => {
    const headers = new Headers({ [API_V1_HEADERS.org]: ORG_PUBLIC, [API_V1_HEADERS.user]: `usr_${"1".padStart(32, "0")}`, [API_V1_HEADERS.abilities]: "root", [API_V1_HEADERS.canReadSensitive]: "1" });
    if (body !== undefined) headers.set("content-type", "application/json");
    const req = new Request(`https://deploy-core.internal/v1/internal/api-v1/${ORG_PUBLIC}${path}`, { method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    return handleApiV1(req, env, "req_1", { subjectId: `usr_${"1".padStart(32, "0")}`, subjectType: "user" }, ORG, ORG_PUBLIC, path, runners);
  };
  const call = async (method: string, path: string, body?: unknown): Promise<{ status: number; body: Record<string, unknown> }> => {
    const res = await raw(method, path, body);
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };
  return { call, raw, calls };
}

describe("supportedOsFromOsRelease()", () => {
  it("matches ID, then each ID_LIKE token, against SUPPORTED_OS", () => {
    expect(supportedOsFromOsRelease(OS_UBUNTU)).toBe("ubuntu debian raspbian pop");
    expect(supportedOsFromOsRelease("ID=manjaro\nID_LIKE=arch")).toBe("arch");
    expect(supportedOsFromOsRelease('ID="rocky"\nID_LIKE="rhel centos fedora"')).toBe("centos fedora rhel ol rocky amzn almalinux");
    expect(supportedOsFromOsRelease("ID=gentoo")).toBe(false);
    expect(supportedOsFromOsRelease(null)).toBe(false);
  });
});

describe("Check connection (PrivateKey/Show::checkConnection)", () => {
  it("reaches the server with `ls /`, once, and pins its host key on first use", async () => {
    await fixture.inCase(async (db) => {
      await set(db, "UPDATE deploy.server_settings SET is_reachable = false, is_usable = false, ssh_host_key = NULL WHERE server_id = 1");
      const t = consoleOf(db, healthy());
      const r = await t.call("POST", `${SERVER}/check-connection`);
      expect([r.status, r.body.data]).toEqual([200, { message: "Server is reachable." }]);
      expect(t.commands()).toEqual(["ls /"]);
      expect(t.calls[0]!.hostKey).toBe("");
      expect(t.calls[0]!.privateKey).toContain("PRIVATE KEY");
      expect(await settings(db)).toMatchObject({ is_reachable: true, is_usable: false, ssh_host_key: KEY_A, ssh_host_key_source: "tofu", ssh_host_key_pending: null });
      // The pinned key is what the next connection checks.
      await t.call("POST", `${SERVER}/check-connection`);
      expect(t.calls[1]!.hostKey).toBe(KEY_A);
    });
  });

  it("a usable server learns its key as 'upgrade'; a server whose checking is off learns none", async () => {
    await fixture.inCase(async (db) => {
      await set(db, "UPDATE deploy.server_settings SET is_reachable = true, is_usable = true, ssh_host_key = NULL WHERE server_id = 1");
      await consoleOf(db, healthy()).call("POST", `${SERVER}/check-connection`);
      expect(await settings(db)).toMatchObject({ ssh_host_key: KEY_A, ssh_host_key_source: "upgrade" });
      await set(db, `UPDATE deploy.server_settings SET ssh_host_key = NULL, ssh_host_key_source = NULL, is_ssh_host_key_check_disabled = true WHERE server_id = 1`);
      const t = consoleOf(db, healthy());
      expect((await t.call("POST", `${SERVER}/check-connection`)).status).toBe(200);
      expect((await settings(db)).ssh_host_key).toBeNull();
    });
  });

  it("an unreachable server: is_reachable false and Coolify's message with the error, escaped", async () => {
    await fixture.inCase(async (db) => {
      await set(db, "UPDATE deploy.server_settings SET is_reachable = true, is_usable = true WHERE server_id = 1");
      const t = consoleOf(db, healthy({ unreachable: 'dial tcp 203.0.113.10:22: connect: connection refused <"x">' }));
      const r = await t.call("POST", `${SERVER}/check-connection`);
      expect(r.status).toBe(422);
      expect(r.body.error?.message).toBe(
        'Server is not reachable.<br><br>Check this <a target="_blank" class="underline" href="https://coolify.io/docs/knowledge-base/server/openssh">documentation</a> for further help.<br><br>Error: dial tcp 203.0.113.10:22: connect: connection refused &lt;&quot;x&quot;&gt;',
      );
      expect(await settings(db)).toMatchObject({ is_reachable: false, ssh_host_key: null });
    });
  });

  it("a changed host key: refused, the new key saved as pending (recordHostKeyMismatch)", async () => {
    await fixture.inCase(async (db) => {
      await set(db, `UPDATE deploy.server_settings SET is_reachable = true, is_usable = true, ssh_host_key = '${KEY_A}', ssh_host_key_source = 'tofu' WHERE server_id = 1`);
      const t = consoleOf(db, healthy({ hostKey: KEY_B }));
      const r = await t.call("POST", `${SERVER}/check-connection`);
      expect(r.status).toBe(422);
      expect(r.body.error?.message).toBe(SERVER_CONNECTION_MESSAGES.unreachable(HOST_KEY_CHANGED_MESSAGE));
      expect(t.calls[0]!.hostKey).toBe(KEY_A);
      expect(await settings(db)).toMatchObject({ is_reachable: false, ssh_host_key: KEY_A, ssh_host_key_pending: KEY_B });
      // The GET of the server tells the page.
      expect((await t.call("GET", SERVER)).body.data?.server).toMatchObject({ sshHostKeyPending: true });
    });
  });

  it("a host key failure while the server still sends the trusted key is a normal connection error", async () => {
    await fixture.inCase(async (db) => {
      await set(db, `UPDATE deploy.server_settings SET is_reachable = true, ssh_host_key = '${KEY_A}' WHERE server_id = 1`);
      const fake = healthy();
      const t = consoleOf(db, fake);
      // The executor says the key changed, but the key it saw is the pinned one.
      const fetcherCalls: Call[] = [];
      const inner = fakeExecutor(fake, fetcherCalls);
      const changed: ExecutorFetch = async (path, init) => {
        const res = await inner(path, init);
        const text = (await res.text()).replace(/\{"t":"out".*\n|\{"t":"exit".*\n/g, "") + JSON.stringify({ t: "error", code: 255, message: HOST_KEY_CHANGED_MESSAGE }) + "\n";
        return new Response(text);
      };
      const env = { ...envWith(null, []), SSH_SESSION: binding(changed) } as Env;
      const runner: ServerRunner = (e, orgId, fn) => withOrg(db, orgId, (tx) => fn(serverContext(tx, orgId, e)));
      const res = await handleServers(env, "req_1", actor, ORG, [SERVER, "check-connection"], new Request(`${BASE}/${SERVER}/check-connection`, { method: "POST" }), runner);
      const body = (await res.json()) as Body;
      expect(body.error?.message).toBe(SERVER_CONNECTION_MESSAGES.unreachable(SERVER_CONNECTION_MESSAGES.trustedKeyStillSent));
      expect((await settings(db)).ssh_host_key_pending).toBeNull();
      expect(t.calls).toEqual([]);
    });
  });

  it("enables a force-disabled server again only when the connection works", async () => {
    await fixture.inCase(async (db) => {
      await set(db, "UPDATE deploy.server_settings SET force_disabled = true, is_reachable = false WHERE server_id = 1");
      expect((await consoleOf(db, healthy({ unreachable: "i/o timeout" })).call("POST", `${SERVER}/check-connection`)).status).toBe(422);
      expect(await settings(db)).toMatchObject({ force_disabled: true, is_reachable: false });
      expect((await consoleOf(db, healthy()).call("POST", `${SERVER}/check-connection`)).status).toBe(200);
      expect(await settings(db)).toMatchObject({ force_disabled: false, is_reachable: true });
    });
  });

  it("skips a server with a placeholder address", async () => {
    await fixture.inCase(async (db) => {
      await set(db, "UPDATE deploy.servers SET ip = '1.2.3.4' WHERE id = 1");
      const t = consoleOf(db, healthy());
      const r = await t.call("POST", `${SERVER}/check-connection`);
      expect(r.body.error?.message).toBe(SERVER_CONNECTION_MESSAGES.unreachable("Server skipped."));
      expect(t.calls).toEqual([]);
    });
  });
});

describe("Validate server (Show::validateServer → ValidateAndInstall)", () => {
  const validate = (db: TransactionalSqlExecutor, fake: Server, body?: unknown) => {
    const t = consoleOf(db, fake);
    return t.call("POST", `${SERVER}/validate`, body).then((r) => ({ ...r, commands: t.commands() }));
  };

  it("validates: reachable, usable, the versions remembered, the details collected, the logs cleared", async () => {
    await fixture.inCase(async (db) => {
      await set(db, "UPDATE deploy.server_settings SET is_reachable = false, is_usable = false WHERE server_id = 1");
      await set(db, `UPDATE deploy.servers SET validation_logs = 'old', is_validating = true, server_metadata = '{"transfer":{"status":"none"}}' WHERE id = 1`);
      const r = await validate(db, healthy());
      expect(r.status).toBe(200);
      expect(r.body.data).toEqual({ message: "Server validated.", info: SERVER_CONNECTION_MESSAGES.proxyNotStarted });
      expect(r.commands.slice(0, 9)).toEqual(["ls /", "cat /etc/os-release", "command -v git", "command -v curl", "command -v jq", "command -v docker", "docker version", expect.stringMatching(/^sh -c 'net='\\''coolify/), "docker compose version"]);
      expect(r.commands.slice(9, 11)).toEqual(["docker version --format json", "docker compose version --short"]);
      expect(r.commands[11]).toMatch(/^echo "---PRETTY_NAME---"/);
      expect(await settings(db)).toMatchObject({ is_reachable: true, is_usable: true, docker_version: "27.3.1", compose_version: "2.29.7", ssh_host_key: KEY_A });
      const s = await server(db);
      expect(s).toMatchObject({ validation_logs: null, is_validating: false });
      expect(s.server_metadata).toMatchObject({ transfer: { status: "none" }, os: "Ubuntu 24.04.1 LTS", arch: "x86_64", kernel: "6.8.0-45-generic", cpus: 4, memory_bytes: 8331264000, uptime_since: "2026-11-01 10:00:00", gpus: [], nvidia_container_toolkit: false });
      // Refresh server details now works.
      const refreshed = await consoleOf(db, healthy()).call("POST", `${SERVER}/refresh-metadata`);
      expect([refreshed.status, refreshed.body.data]).toEqual([200, { message: "Server details refreshed." }]);
    });
  });

  it("an unreachable server: the modal's copy, saved in validation_logs", async () => {
    await fixture.inCase(async (db) => {
      const r = await validate(db, healthy({ unreachable: "no route to host" }));
      const expected =
        'Server is not reachable. Please validate your configuration and connection.<br>Check this <a target="_blank" class="text-black underline dark:text-white" href="https://coolify.io/docs/knowledge-base/server/openssh">documentation</a> for further help. <br><br><div class="text-error">Error: no route to host</div>';
      expect([r.status, r.body.error?.message]).toEqual([422, expected]);
      expect((await server(db)).validation_logs).toBe(expected);
    });
  });

  it("an unsupported OS", async () => {
    await fixture.inCase(async (db) => {
      const r = await validate(db, healthy({}, { "cat /etc/os-release": { out: 'NAME="Gentoo"\nID=gentoo' } }));
      const expected = 'Server OS type is not supported. Please install Docker manually before continuing: <a target="_blank" class="underline" href="https://docs.docker.com/engine/install/#server">documentation</a>.';
      expect([r.status, r.body.error?.message]).toEqual([422, expected]);
      expect((await server(db)).validation_logs).toBe(expected);
      expect(r.commands).toEqual(["ls /", "cat /etc/os-release"]);
    });
  });

  it("missing prerequisites", async () => {
    await fixture.inCase(async (db) => {
      const missing = healthy({}, { "command -v jq": { exit: 1 }, "command -v git": { exit: 1 } });
      const r = await validate(db, missing, { install: false });
      expect([r.status, r.body.error?.message]).toEqual([422, "Prerequisites (git, jq) are not installed. Please install them before continuing."]);
      // The modal would install them: that step is not ported.
      const installing = await validate(db, missing);
      expect([installing.status, installing.body.error?.code, installing.body.error?.message]).toEqual([501, "unsupported", SERVER_CONNECTION_MESSAGES.installUnavailable]);
    });
  });

  it("Docker missing: not usable; the install step answers 501", async () => {
    await fixture.inCase(async (db) => {
      await set(db, "UPDATE deploy.server_settings SET is_usable = true WHERE server_id = 1");
      const noDocker = healthy({}, { "command -v docker": { exit: 1 }, "docker compose version": { exit: 127 } });
      const r = await validate(db, noDocker, { install: false });
      expect([r.status, r.body.error?.message]).toEqual([422, 'Docker Engine is not installed. Please install Docker manually before continuing: <a target="_blank" class="underline" href="https://docs.docker.com/engine/install/#server">documentation</a>.']);
      expect((await settings(db)).is_usable).toBe(false);
      const installing = await validate(db, noDocker);
      expect([installing.status, installing.body.error?.message]).toEqual([501, SERVER_CONNECTION_MESSAGES.installUnavailable]);
      expect((await server(db)).validation_logs).toBe(SERVER_CONNECTION_MESSAGES.installUnavailable);
    });
  });

  it("Docker too old, or a version that cannot be read", async () => {
    await fixture.inCase(async (db) => {
      const r = await validate(db, healthy({}, { "docker version --format json": { out: DOCKER_JSON("20.10.7") } }));
      expect([r.status, r.body.error?.message]).toEqual([422, 'Docker Engine 20.10.7 is installed, but Freeploy needs version 24 or newer. Please upgrade Docker: <a target="_blank" class="underline" href="https://docs.docker.com/engine/install/#server">documentation</a>.']);
      expect(await settings(db)).toMatchObject({ is_usable: false, is_reachable: true, docker_version: "20.10.7" });
      const unread = await validate(db, healthy({}, { "docker version --format json": { out: "Welcome!\n" + DOCKER_JSON("27.0.0") } }));
      expect(unread.body.error?.message).toBe(
        'Freeploy could not read the Docker Engine version. Run "docker version --format json" on the server as the root user. It must exit without an error and print only JSON. Text from shell startup files (for example ~/.bashrc) breaks the output.',
      );
    });
  });

  it("refuses a transferred server before anything runs", async () => {
    await fixture.inCase(async (db) => {
      await set(db, `UPDATE deploy.servers SET server_metadata = '{"transfer":{"status":"transferred"}}' WHERE id = 1`);
      const r = await validate(db, healthy());
      expect([r.status, r.body.error?.message, r.commands]).toEqual([422, SERVER_SERVICE_MESSAGES.cannotRevalidate, []]);
    });
  });
});

describe("Refresh server details (Show::refreshServerMetadata)", () => {
  it("asks for a validation first; then collects the details", async () => {
    await fixture.inCase(async (db) => {
      await set(db, "UPDATE deploy.server_settings SET is_reachable = false, is_usable = false WHERE server_id = 1");
      const first = await consoleOf(db, healthy()).call("POST", `${SERVER}/refresh-metadata`);
      expect([first.status, first.body.error?.message]).toEqual([422, "Validate the server connection before fetching details."]);
      await set(db, "UPDATE deploy.server_settings SET is_reachable = true, is_usable = true WHERE server_id = 1");
      const failed = await consoleOf(db, healthy({ unreachable: "timeout" })).call("POST", `${SERVER}/refresh-metadata`);
      expect([failed.status, failed.body.error?.message]).toEqual([422, "Could not collect server details. Check the application logs for the remote command output."]);
      const t = consoleOf(db, healthy());
      const r = await t.call("POST", `${SERVER}/refresh-metadata`);
      expect([r.status, r.body.data]).toEqual([200, { message: "Server details refreshed." }]);
      expect((await server(db)).server_metadata).toMatchObject({ os: "Ubuntu 24.04.1 LTS", cpus: 4 });
    });
  });
});

describe("A new private key is checked (PrivateKey/Show::setPrivateKey)", () => {
  it("keeps a key the server accepts; brings the old key back when it refuses the new one", async () => {
    await fixture.inCase(async (db) => {
      await set(db, "UPDATE deploy.server_settings SET is_reachable = true, is_usable = true WHERE server_id = 1");
      // Learn the old key's text from a first check.
      const probe = consoleOf(db, healthy());
      await probe.call("POST", `${SERVER}/check-connection`);
      const oldKey = probe.calls[0]!.privateKey;
      const t = consoleOf(db, healthy({ accepts: (k) => k === oldKey }));
      const refused = await t.call("PATCH", `${SERVER}/private-key`, { private_key_uuid: OTHER_KEY });
      expect(refused.status).toBe(422);
      expect(refused.body.error?.message).toBe(SERVER_CONNECTION_MESSAGES.unreachable("ssh: handshake failed: ssh: unable to authenticate, attempted methods [none publickey]"));
      expect((await server(db)).private_key_id).toBe(1);
      // The new key was tried, then the old one again (refresh + validateConnection()).
      expect(t.calls.map((c) => c.privateKey === oldKey)).toEqual([false, true]);
      expect((await settings(db)).is_reachable).toBe(true);
      const accepted = await consoleOf(db, healthy()).call("PATCH", `${SERVER}/private-key`, { private_key_uuid: OTHER_KEY });
      expect([accepted.status, accepted.body.data]).toEqual([200, { message: "Private key updated successfully." }]);
      expect((await server(db)).private_key_id).toBe(2);
    });
  });
});

describe("DP-290: no transaction is held while a validation runs commands", () => {
  it("the console's Validate and Check connection, and what they saved, committed as they go", async () => {
    await fixture.inCase(async (base) => {
      const t = tracked(base);
      const held: number[] = [];
      const fake = healthy({ during: () => held.push(t.open()) });
      await set(base, "UPDATE deploy.server_settings SET is_reachable = false, is_usable = false WHERE server_id = 1");
      const r = await consoleOf(t.db, fake).call("POST", `${SERVER}/validate`);
      expect(r.status).toBe(200);
      const c = await consoleOf(t.db, fake).call("POST", `${SERVER}/check-connection`);
      expect(c.status).toBe(200);
      expect(held.length).toBeGreaterThan(5);
      expect(held.every((n) => n === 0)).toBe(true);
      expect(await settings(base)).toMatchObject({ is_reachable: true, is_usable: true });
    });
  });

  it("the API's validate", async () => {
    await fixture.inCase(async (base) => {
      const t = tracked(base);
      const held: number[] = [];
      const r = await apiOf(t.db, healthy({ during: () => held.push(t.open()) })).call("POST", `/servers/${SERVER}/validate`, {});
      expect(r.status).toBe(201);
      expect(held.length).toBeGreaterThan(5);
      expect(held.every((n) => n === 0)).toBe(true);
    });
  });

  it("a validation that breaks off keeps what it saved before (no rollback of is_reachable or the cleared logs)", async () => {
    await fixture.inCase(async (base) => {
      await set(base, "UPDATE deploy.server_settings SET is_reachable = false, is_usable = false WHERE server_id = 1");
      await set(base, "UPDATE deploy.servers SET validation_logs = 'old' WHERE id = 1");
      const fake = healthy({
        during: () => {
          if (calls.at(-1)?.commands.join("\n") === "docker compose version") throw new Error("the executor went away");
        },
      });
      const t = consoleOf(base, fake);
      const calls = t.calls;
      const r = await t.call("POST", `${SERVER}/validate`);
      expect(r.status).toBeGreaterThanOrEqual(400);
      expect(await settings(base)).toMatchObject({ is_reachable: true });
      expect((await server(base)).validation_logs).toBeNull();
    });
  });
});

describe("The API's validation with the SSH executor", () => {
  it("POST /servers/{uuid}/validate runs ValidateServer now and answers Coolify's 201", async () => {
    await fixture.inCase(async (db) => {
      await set(db, "UPDATE deploy.server_settings SET is_reachable = false, is_usable = false WHERE server_id = 1");
      const api = apiOf(db, healthy());
      const r = await api.call("POST", `/servers/${SERVER}/validate`, {});
      expect(r).toEqual({ status: 201, body: { message: "Validation started." } });
      expect(await settings(db)).toMatchObject({ is_reachable: true, is_usable: true });
      // ValidateServer (the action) does not collect the details.
      expect(api.calls.map((c) => c.commands[0])).not.toContainEqual(expect.stringMatching(/PRETTY_NAME/));
    });
  });

  it("a failed validation still answers 201; its reason is in validation_logs", async () => {
    await fixture.inCase(async (db) => {
      const r = await apiOf(db, healthy({}, { "command -v docker": { exit: 1 } })).call("POST", `/servers/${SERVER}/validate`, {});
      expect(r.status).toBe(201);
      expect((await server(db)).validation_logs).toBe('Docker Engine is not installed. Please install Docker manually before continuing: <a target="_blank" class="text-black underline dark:text-white" href="https://docs.docker.com/engine/install/#server">documentation</a>.');
    });
  });

  it("with install: the job's run; where it would install Docker, a 501", async () => {
    await fixture.inCase(async (db) => {
      const ok = await apiOf(db, healthy()).call("POST", `/servers/${SERVER}/validate`, { install: true });
      expect(ok).toEqual({ status: 201, body: { message: "Validation and installation started." } });
      expect((await server(db)).server_metadata).toMatchObject({ os: "Ubuntu 24.04.1 LTS" });
      const install = await apiOf(db, healthy({}, { "command -v docker": { exit: 1 } })).call("POST", `/servers/${SERVER}/validate`, { install: true });
      expect(install).toEqual({ status: 501, body: { message: SERVER_CONNECTION_MESSAGES.installUnavailable } });
      expect(await server(db)).toMatchObject({ is_validating: false, validation_logs: SERVER_CONNECTION_MESSAGES.installUnavailable });
    });
  });

  it("instant_validate on update validates after the save", async () => {
    await fixture.inCase(async (db) => {
      await set(db, "UPDATE deploy.server_settings SET is_reachable = false, is_usable = false WHERE server_id = 1");
      const api = apiOf(db, healthy());
      const r = await api.call("PATCH", `/servers/${SERVER}`, { name: "renamed", instant_validate: true });
      expect(r).toEqual({ status: 201, body: { uuid: SERVER } });
      expect(await settings(db)).toMatchObject({ is_reachable: true, is_usable: true });
      expect(api.calls[0]!.commands).toEqual(["ls /"]);
    });
  });

  it("instant_validate on create validates the new server", async () => {
    await fixture.inCase(async (db) => {
      const api = apiOf(db, healthy());
      const r = await api.call("POST", "/servers", { ip: "198.51.100.7", private_key_uuid: "k1parityprivatekey000001", instant_validate: true });
      expect(r.status).toBe(201);
      const uuid = String(r.body.uuid);
      const [created] = await rows(db, `SELECT ss.is_reachable, ss.is_usable, ss.ssh_host_key FROM deploy.servers s JOIN deploy.server_settings ss ON ss.server_id = s.id WHERE s.uuid = '${uuid}'`);
      expect(created).toEqual({ is_reachable: true, is_usable: true, ssh_host_key: KEY_A });
    });
  });
});

describe("without the SSH executor (no SSH_SESSION binding: prod) every 501 is unchanged", () => {
  it("the console's routes", async () => {
    await fixture.inCase(async (db) => {
      const t = consoleOf(db, null);
      const validate = await t.call("POST", `${SERVER}/validate`);
      expect(validate.status).toBe(501);
      expect(validate.body.error).toMatchObject({ code: "unsupported", message: "Validating the server needs the SSH executor, which is not available yet." });
      const check = await t.call("POST", `${SERVER}/check-connection`);
      expect([check.status, check.body.error?.message]).toEqual([501, "Checking the connection needs the SSH executor, which is not available yet."]);
      await set(db, "UPDATE deploy.server_settings SET is_reachable = true, is_usable = true WHERE server_id = 1");
      const details = await t.call("POST", `${SERVER}/refresh-metadata`);
      expect([details.status, details.body.error?.message]).toEqual([501, "Fetching server details needs the SSH executor, which is not available yet."]);
      // The key is stored unchecked, as before.
      const key = await t.call("PATCH", `${SERVER}/private-key`, { private_key_uuid: OTHER_KEY });
      expect([key.status, key.body.data]).toEqual([200, { message: "Private key updated successfully." }]);
      expect((await server(db)).private_key_id).toBe(2);
    });
  });

  it("the API's routes", async () => {
    await fixture.inCase(async (db) => {
      const api = apiOf(db, null);
      expect(await api.call("POST", `/servers/${SERVER}/validate`, {})).toEqual({ status: 501, body: { message: SERVER_SERVICE_MESSAGES.validateUnavailable } });
      expect(await api.call("PATCH", `/servers/${SERVER}`, { name: "renamed", instant_validate: true })).toEqual({ status: 501, body: { message: SERVER_UPDATE_MESSAGES.validateUnavailable } });
      expect(await api.call("POST", "/servers", { ip: "198.51.100.7", private_key_uuid: "k1parityprivatekey000001", instant_validate: true })).toEqual({ status: 501, body: { message: SERVERS_API_MESSAGES.validateUnavailable } });
      expect(await rows(db, "SELECT name FROM deploy.servers WHERE id = 1")).toEqual([{ name: expect.not.stringMatching(/^renamed$/) }]);
      expect(await rows(db, "SELECT 1 FROM deploy.servers WHERE ip = '198.51.100.7'")).toEqual([]);
    });
  });
});

describe("the SSH validation rate limit (Server::throttleValidation, DP-127)", () => {
  const THROTTLED = /^Too many server validations\. Please try again in (\d+) seconds\.$/;
  const counters = (db: TransactionalSqlExecutor) => rows(db, `SELECT "key", attempts FROM deploy.server_validation_limits ORDER BY "key"`);
  /** The org's counter at `attempts`, its window running for another `seconds`. */
  const preset = (db: TransactionalSqlExecutor, key: string, attempts: number, seconds = 1800) =>
    set(db, `INSERT INTO deploy.server_validation_limits (org_id, "key", attempts, available_at) VALUES ('${ORG}', '${key}', ${attempts}, now() + interval '${seconds} seconds')`);

  it("the limits are generous: 10 failed attempts per server address in 10 minutes, 60 per organization in an hour", () => {
    expect(SERVER_VALIDATION_LIMITS).toEqual({ perAddress: { maxAttempts: 10, decaySeconds: 600 }, perOrg: { maxAttempts: 60, decaySeconds: 3600 } });
    expect(validationThrottledMessage(42)).toBe("Too many server validations. Please try again in 42 seconds.");
  });

  it("Check connection: the 11th failed attempt on one address in its window is refused before anything connects", async () => {
    await fixture.inCase(async (db) => {
      const t = consoleOf(db, healthy({ unreachable: "connection refused" }));
      for (let i = 0; i < 10; i++) expect((await t.call("POST", `${SERVER}/check-connection`)).status).toBe(422);
      expect(t.calls).toHaveLength(10);
      const limited = await t.call("POST", `${SERVER}/check-connection`);
      expect(limited.status).toBe(429);
      expect(limited.body.error?.code).toBe("rate_limited");
      const seconds = Number(THROTTLED.exec(limited.body.error?.message ?? "")?.[1]);
      expect(seconds).toBeGreaterThan(590);
      expect(seconds).toBeLessThanOrEqual(600);
      expect(t.calls).toHaveLength(10);
      expect(await counters(db)).toEqual([
        { key: "ip:203.0.113.10", attempts: 10 },
        { key: "team", attempts: 10 },
      ]);
      // Validate, Refresh server details and a new private key count against the same limit.
      await set(db, "UPDATE deploy.server_settings SET is_reachable = true, is_usable = true WHERE server_id = 1");
      expect((await t.call("POST", `${SERVER}/validate`)).status).toBe(429);
      expect((await t.call("POST", `${SERVER}/refresh-metadata`)).status).toBe(429);
      const key = await t.call("PATCH", `${SERVER}/private-key`, { private_key_uuid: OTHER_KEY });
      expect([key.status, key.body.error?.message]).toEqual([429, expect.stringMatching(THROTTLED)]);
      expect((await server(db)).private_key_id).toBe(1);
      expect(t.calls).toHaveLength(10);
    });
  });

  it("a connection that works gives its attempt back (refundValidationAttempt): only failed logins use up the limit", async () => {
    await fixture.inCase(async (db) => {
      const t = consoleOf(db, healthy());
      for (let i = 0; i < 15; i++) expect((await t.call("POST", `${SERVER}/check-connection`)).status).toBe(200);
      expect(await counters(db)).toEqual([
        { key: "ip:203.0.113.10", attempts: 0 },
        { key: "team", attempts: 0 },
      ]);
      // A validation, its details, a refresh and a new private key the server accepts give theirs back too.
      expect((await t.call("POST", `${SERVER}/validate`)).status).toBe(200);
      expect((await t.call("POST", `${SERVER}/refresh-metadata`)).status).toBe(200);
      expect((await t.call("PATCH", `${SERVER}/private-key`, { private_key_uuid: OTHER_KEY })).status).toBe(200);
      expect(await counters(db)).toEqual([
        { key: "ip:203.0.113.10", attempts: 0 },
        { key: "team", attempts: 0 },
      ]);
      // A failure after a success counts.
      await consoleOf(db, healthy({ unreachable: "timeout" })).call("POST", `${SERVER}/check-connection`);
      expect(await counters(db)).toEqual([
        { key: "ip:203.0.113.10", attempts: 1 },
        { key: "team", attempts: 1 },
      ]);
    });
  });

  it("the organization's cap applies across addresses; a limit whose window ended counts again", async () => {
    await fixture.inCase(async (db) => {
      await preset(db, "team", 60, 1200);
      const t = consoleOf(db, healthy());
      const limited = await t.call("POST", `${SERVER}/validate`);
      expect(limited.status).toBe(429);
      expect(Number(THROTTLED.exec(limited.body.error?.message ?? "")?.[1])).toBeGreaterThan(1190);
      const api = apiOf(db, healthy());
      const res = await api.raw("POST", `/servers/${SERVER}/validate`, {});
      expect(res.status).toBe(429);
      const body = (await res.json()) as { message: string };
      expect(body.message).toMatch(THROTTLED);
      expect(res.headers.get("retry-after")).toBe(THROTTLED.exec(body.message)![1]);
      // instant_validate: refused before the server is created or saved.
      const created = await api.call("POST", "/servers", { ip: "198.51.100.7", private_key_uuid: "k1parityprivatekey000001", instant_validate: true });
      expect([created.status, created.body.message]).toEqual([429, expect.stringMatching(THROTTLED)]);
      expect(await rows(db, "SELECT 1 FROM deploy.servers WHERE ip = '198.51.100.7'")).toEqual([]);
      const updated = await api.call("PATCH", `/servers/${SERVER}`, { name: "renamed", instant_validate: true });
      expect(updated.status).toBe(429);
      expect(await rows(db, "SELECT name FROM deploy.servers WHERE id = 1")).toEqual([{ name: expect.not.stringMatching(/^renamed$/) }]);
      expect([...t.calls, ...api.calls]).toEqual([]);
      // The window ends: the next attempt counts from one.
      await set(db, `UPDATE deploy.server_validation_limits SET available_at = now() - interval '1 second' WHERE "key" = 'team'`);
      expect((await t.call("POST", `${SERVER}/check-connection`)).status).toBe(200);
    });
  });

  it("instant_validate counts the address the request names", async () => {
    await fixture.inCase(async (db) => {
      await preset(db, "ip:198.51.100.7", 10);
      const api = apiOf(db, healthy());
      const created = await api.call("POST", "/servers", { ip: "198.51.100.7", private_key_uuid: "k1parityprivatekey000001", instant_validate: true });
      expect(created.status).toBe(429);
      // Without instant_validate nothing connects, and nothing is counted.
      expect((await api.call("POST", "/servers", { ip: "198.51.100.7", private_key_uuid: "k1parityprivatekey000001" })).status).toBe(201);
      expect(await counters(db)).toEqual([{ key: "ip:198.51.100.7", attempts: 10 }]);
    });
  });

  it("has no effect without the SSH executor: the 501s are unchanged and nothing is counted", async () => {
    await fixture.inCase(async (db) => {
      await preset(db, "team", 60);
      await set(db, "UPDATE deploy.server_settings SET is_reachable = true, is_usable = true WHERE server_id = 1");
      const t = consoleOf(db, null);
      expect((await t.call("POST", `${SERVER}/validate`)).status).toBe(501);
      expect((await t.call("POST", `${SERVER}/check-connection`)).status).toBe(501);
      expect((await t.call("POST", `${SERVER}/refresh-metadata`)).status).toBe(501);
      expect((await t.call("PATCH", `${SERVER}/private-key`, { private_key_uuid: OTHER_KEY })).status).toBe(200);
      const api = apiOf(db, null);
      expect(await api.call("POST", `/servers/${SERVER}/validate`, {})).toEqual({ status: 501, body: { message: SERVER_SERVICE_MESSAGES.validateUnavailable } });
      expect(await api.call("POST", "/servers", { ip: "198.51.100.7", private_key_uuid: "k1parityprivatekey000001", instant_validate: true })).toEqual({ status: 501, body: { message: SERVERS_API_MESSAGES.validateUnavailable } });
      expect(await counters(db)).toEqual([{ key: "team", attempts: 60 }]);
    });
  });
});

describe("installing the prerequisites and Docker Engine during a validation (DP-128)", () => {
  /** InstallDocker's base64_encode() of its daemon.json literal, as PHP gives it. */
  const DAEMON_B64 =
    "ewogICAgICAgICAgICAibG9nLWRyaXZlciI6ICJqc29uLWZpbGUiLAogICAgICAgICAgICAibG9nLW9wdHMiOiB7CiAgICAgICAgICAgICAgIm1heC1zaXplIjogIjEwbSIsCiAgICAgICAgICAgICAgIm1heC1maWxlIjogIjMiCiAgICAgICAgICAgIH0KICAgICAgICAgIH0=";

  /** A fake SERVER_INSTALL_WORKFLOW binding that records the instances it is asked to create. */
  function workflow() {
    const created: Array<{ id: string; params: ServerInstallParams }> = [];
    return { created, binding: { create: async (o: { id: string; params: ServerInstallParams }) => void created.push(o) } as NonNullable<Env["SERVER_INSTALL_WORKFLOW"]> };
  }

  /** The Workflow's steps run at once; its sleeps are recorded. */
  function steps() {
    const names: string[] = [];
    const sleeps: number[] = [];
    const s: InstallSteps = {
      do: async (name, fn) => {
        names.push(name);
        return fn();
      },
      sleep: async (_name, seconds) => void sleeps.push(seconds),
    };
    return { s, names, sleeps };
  }

  /** The fake server, where an installation batch runs `onInstall` (it installs what the case says) and prints a few lines. */
  function installing(server: Server, onInstall: (kind: "prerequisites" | "docker") => void, calls: Call[]): ExecutorFetch {
    const inner = fakeExecutor(server, calls);
    return async (path, init) => {
      const commands = (JSON.parse(init.body) as { commands: string[] }).commands;
      const kind = commands[0] === "echo 'Installing Prerequisites...'" ? "prerequisites" : commands[0] === "echo 'Installing Docker Engine...'" ? "docker" : null;
      if (kind === null) return inner(path, init);
      calls.push({ commands, hostKey: "", privateKey: "" });
      onInstall(kind);
      const events = [{ t: "hostkey", key: server.hostKey }, { t: "out", line: commands[0]!.slice(6, -1) }, { t: "out", line: "Reading package lists..." }, { t: "exit", code: 0 }];
      return new Response(events.map((e) => JSON.stringify(e)).join("\n") + "\n");
    };
  }

  const opsEnv = (fetcher: ExecutorFetch) => ({ SSH_SESSION: binding(fetcher), DEPLOY_ENCRYPTION_KEY: TEST_KEK });

  it("InstallPrerequisites' and InstallDocker's commands, per OS", () => {
    expect(installPrerequisitesCommands("ubuntu debian raspbian pop")).toEqual([
      "echo 'Installing Prerequisites...'",
      "apt-get update -y",
      "command -v curl >/dev/null || apt install -y curl",
      "command -v wget >/dev/null || apt install -y wget",
      "command -v git >/dev/null || apt install -y git",
      "command -v jq >/dev/null || apt install -y jq",
      "echo 'Prerequisites installed successfully.'",
    ]);
    expect(installPrerequisitesCommands("arch")).toEqual(["echo 'Installing Prerequisites for Arch Linux...'", "pacman -Syu --noconfirm --needed curl wget git jq", "echo 'Prerequisites installed successfully.'"]);
    expect(installPrerequisitesCommands("alpine")[1]).toBe("sed -i '/^#.*\\/community/s/^#//' /etc/apk/repositories 2>/dev/null || true");
    expect(installPrerequisitesCommands("centos fedora rhel ol rocky amzn almalinux")[1]).toBe("command -v curl >/dev/null || dnf install -y curl");
    expect(() => installPrerequisitesCommands(false)).toThrow(SERVER_INSTALL_MESSAGES.prerequisitesOsUnsupported);
    const debian = installDockerCommands("ubuntu debian raspbian pop", false);
    expect(debian[0]).toBe("echo 'Installing Docker Engine...'");
    expect(debian[1]).toMatch(/^curl -fsSL https:\/\/get\.docker\.com \| sh \|\| \(\. \/etc\/os-release && DOCKER_CODENAME=/);
    expect(debian).toContain(`test ! -s /etc/docker/daemon.json && echo '${DAEMON_B64}' | base64 -d | tee /etc/docker/daemon.json > /dev/null`);
    expect(debian).toContain("jq -s '.[0] * .[1]' /etc/docker/daemon.json.coolify /etc/docker/daemon.json | tee /etc/docker/daemon.json.appended > /dev/null");
    expect(debian.slice(-4)).toEqual(["systemctl enable docker >/dev/null 2>&1 || true", "systemctl restart docker", expect.stringMatching(/^sh -c 'net='\\''coolify/), "echo 'Done!'"]);
    const alpineSwarm = installDockerCommands("alpine", true);
    expect(alpineSwarm[1]).toBe("apk update && apk add docker docker-cli-buildx docker-cli-compose && mkdir -p /etc/docker");
    expect(alpineSwarm.slice(-3)).toEqual(["rc-update add docker default", "rc-service docker restart", "docker network create --attachable --driver overlay coolify-overlay >/dev/null 2>&1 || true"]);
    expect(installDockerCommands("sles opensuse-leap opensuse-tumbleweed", false)[1]).toMatch(/zypper addrepo/);
    expect(() => installDockerCommands(false, false)).toThrow(SERVER_INSTALL_MESSAGES.dockerOsUnsupported);
  });

  it("the page: missing prerequisites start the installation Workflow and the answer says so; is_validating holds", async () => {
    await fixture.inCase(async (db) => {
      await set(db, "UPDATE deploy.servers SET validation_logs = 'old' WHERE id = 1");
      const wf = workflow();
      const t = consoleOf(db, healthy({}, { "command -v jq": { exit: 1 } }), { SERVER_INSTALL_WORKFLOW: wf.binding });
      const r = await t.call("POST", `${SERVER}/validate`);
      expect([r.status, r.body.data]).toEqual([200, { message: SERVER_INSTALL_MESSAGES.installStarted("prerequisites"), installing: "prerequisites" }]);
      expect(wf.created).toEqual([{ id: expect.stringMatching(/^install-s1parityserveruuid000001-\d+$/), params: { orgId: ORG, serverId: "1", flow: "page", step: "prerequisites", tries: 0 } }]);
      expect(await server(db)).toMatchObject({ validation_logs: null, is_validating: true });
      // Without installation the modal's copy, as before.
      const noInstall = await t.call("POST", `${SERVER}/validate`, { install: false });
      expect([noInstall.status, noInstall.body.error?.message]).toEqual([422, "Prerequisites (jq) are not installed. Please install them before continuing."]);
      expect(wf.created).toHaveLength(1);
    });
  });

  it("DP-291: a connection that breaks after it was validated is unreachable, not Docker missing — nothing is installed", async () => {
    await fixture.inCase(async (db) => {
      const handshake = "the SSH handshake timed out after 10s (the server accepted the connection but did not answer): i/o timeout";
      for (const command of ["command -v git", "command -v docker", "docker version", "docker compose version"]) {
        await set(db, "UPDATE deploy.server_settings SET is_reachable = true, is_usable = true WHERE server_id = 1");
        const wf = workflow();
        const t = consoleOf(db, healthy({}, { [command]: { broken: handshake } }), { SERVER_INSTALL_WORKFLOW: wf.binding });
        const r = await t.call("POST", `${SERVER}/validate`);
        expect(r.status).toBe(422);
        expect(r.body.error?.message).toContain("Server is not reachable.");
        expect(r.body.error?.message).toContain("i/o timeout");
        // DP-308: the handshake that timed out says what it likely means.
        expect(r.body.error?.message).toContain(SILENT_SERVER_HINT);
        expect(wf.created).toEqual([]);
        // Docker was not marked unusable by a check that never reached it.
        expect((await settings(db)).is_usable).toBe(true);
      }
      // The job's run saves the reason as an unreachable server's.
      const wf = workflow();
      const api = apiOf(db, healthy({}, { "command -v docker": { broken: handshake } }), { SERVER_INSTALL_WORKFLOW: wf.binding });
      expect((await api.call("POST", `/servers/${SERVER}/validate`, { install: true })).status).toBe(201);
      expect(wf.created).toEqual([]);
      expect((await server(db)).validation_logs).toContain("i/o timeout");
      expect((await server(db)).validation_logs).toContain(SILENT_SERVER_HINT);
    });
  });

  it("DP-308: the hint goes with a timed-out handshake only, in every flow's copy", () => {
    const handshake = "the SSH handshake timed out after 10s (the server accepted the connection but did not answer): i/o timeout";
    expect(SILENT_SERVER_HINT).toBe("The server accepts connections but does not answer; it may be out of memory. Reboot it from your provider.");
    expect(SERVER_CONNECTION_MESSAGES.unreachable(handshake)).toMatch(new RegExp(`i/o timeout<br><br>${SILENT_SERVER_HINT}$`));
    expect(SERVER_CONNECTION_MESSAGES.unreachable("dial tcp 203.0.113.10:22: connect: connection refused")).not.toContain(SILENT_SERVER_HINT);
    expect(SERVER_CONNECTION_MESSAGES.unreachable(null)).not.toContain(SILENT_SERVER_HINT);
  });

  it("the API's validate with install: Docker missing starts the job's Workflow; 201 as Coolify answers", async () => {
    await fixture.inCase(async (db) => {
      const wf = workflow();
      const api = apiOf(db, healthy({}, { "command -v docker": { exit: 1 } }), { SERVER_INSTALL_WORKFLOW: wf.binding });
      expect(await api.call("POST", `/servers/${SERVER}/validate`, { install: true })).toEqual({ status: 201, body: { message: "Validation and installation started." } });
      expect(wf.created.map((c) => c.params)).toEqual([{ orgId: ORG, serverId: "1", flow: "job", step: "docker", tries: 0 }]);
      expect((await server(db)).is_validating).toBe(true);
      // ValidateServer (without install) never installs.
      expect((await api.call("POST", `/servers/${SERVER}/validate`, {})).status).toBe(201);
      expect(wf.created).toHaveLength(1);
    });
  });

  it("the Workflow: installs the prerequisites, then Docker (with the CA certificate and the default destination), then the validation passes", async () => {
    await fixture.inCase(async (db) => {
      await set(db, "DELETE FROM deploy.ssl_certificates WHERE server_id = 1");
      await set(db, "DELETE FROM deploy.standalone_dockers WHERE server_id = 1");
      await set(db, "UPDATE deploy.server_settings SET is_reachable = true, is_usable = false WHERE server_id = 1");
      await set(db, "UPDATE deploy.servers SET is_validating = true, validation_logs = NULL WHERE id = 1");
      const fake = healthy({}, { "command -v jq": { exit: 1 }, "command -v docker": { exit: 1 }, "docker compose version": { exit: 127 } });
      const calls: Call[] = [];
      const installed: string[] = [];
      const fetcher = installing(
        fake,
        (kind) => {
          installed.push(kind);
          if (kind === "prerequisites") fake.answers["command -v jq"] = { out: "/usr/bin/jq" };
          else Object.assign(fake.answers, { "command -v docker": { out: "/usr/bin/docker" }, "docker compose version": { out: "Docker Compose version v2.29.7" } });
        },
        calls,
      );
      const run = steps();
      const job: ServerInstallParams = { orgId: ORG, serverId: "1", flow: "job", step: "prerequisites", tries: 0 };
      await runInstallJob(run.s, sqlInstallJobOps(db, opsEnv(fetcher), job), job);
      expect(installed).toEqual(["prerequisites", "docker"]);
      expect(run.names).toEqual(["install prerequisites 0", "validate 1", "install docker 1", "validate 2", "finish"]);
      // The job validates again 30 seconds after each installation.
      expect(run.sleeps).toEqual([30, 30]);
      // The CA certificate's files were written before Docker was installed.
      const dockerAt = calls.findIndex((c) => c.commands[0] === "echo 'Installing Docker Engine...'");
      expect(calls.slice(0, dockerAt).some((c) => c.commands.some((cmd) => cmd.includes("/data/coolify/ssl")))).toBe(true);
      expect(await rows(db, "SELECT common_name, is_ca_certificate FROM deploy.ssl_certificates WHERE server_id = 1")).toEqual([{ common_name: "Coolify CA Certificate", is_ca_certificate: true }]);
      expect(await rows(db, "SELECT name, network FROM deploy.standalone_dockers WHERE server_id = 1")).toEqual([{ name: "freeploy", network: "coolify" }]);
      expect(await settings(db)).toMatchObject({ is_reachable: true, is_usable: true, docker_version: "27.3.1" });
      // The job keeps what the installations printed; is_validating ends with the loop.
      const s = await server(db);
      expect(s.is_validating).toBe(false);
      expect(s.validation_logs).toBe("Installing Prerequisites...\nReading package lists...\nInstalling Docker Engine...\nReading package lists...\n");
    });
  });

  it("the page's loop gives up after three installations, with the modal's copy", async () => {
    await fixture.inCase(async (db) => {
      const calls: Call[] = [];
      const fetcher = installing(healthy({}, { "command -v git": { exit: 1 } }), () => undefined, calls);
      const run = steps();
      const job: ServerInstallParams = { orgId: ORG, serverId: "1", flow: "page", step: "prerequisites", tries: 0 };
      await runInstallJob(run.s, sqlInstallJobOps(db, opsEnv(fetcher), job), job);
      expect(run.names.filter((n) => n.startsWith("install"))).toEqual(["install prerequisites 0", "install prerequisites 1", "install prerequisites 2"]);
      expect(run.sleeps).toEqual([]);
      expect(await server(db)).toMatchObject({ is_validating: false, validation_logs: "Prerequisites (git) could not be installed. Please install them manually before continuing." });
    });
  });

  it("the job's copy when it gives up; an installation that cannot run is saved as the job saves an error", async () => {
    await fixture.inCase(async (db) => {
      const fetcher = installing(healthy({}, { "command -v docker": { exit: 1 } }), () => undefined, []);
      const job: ServerInstallParams = { orgId: ORG, serverId: "1", flow: "job", step: "docker", tries: 2 };
      await runInstallJob(steps().s, sqlInstallJobOps(db, opsEnv(fetcher), job), job);
      expect((await server(db)).validation_logs).toBe('Docker Engine could not be installed after 3 attempts. Please install Docker manually before continuing: <a target="_blank" class="underline" href="https://docs.docker.com/engine/install/#server">documentation</a>.');
      const gentoo = installing(healthy({}, { "cat /etc/os-release": { out: "ID=gentoo" } }), () => undefined, []);
      const run = steps();
      const first: ServerInstallParams = { ...job, step: "prerequisites", tries: 0 };
      await runInstallJob(run.s, sqlInstallJobOps(db, opsEnv(gentoo), first), first);
      expect(run.names).toEqual(["install prerequisites 0", "failed 0"]);
      expect(await server(db)).toMatchObject({ is_validating: false, validation_logs: "An error occurred during validation: " + SERVER_INSTALL_MESSAGES.prerequisitesOsUnsupported });
    });
  });

  it("without the installation Workflow the install step still answers its 501", async () => {
    await fixture.inCase(async (db) => {
      const r = await consoleOf(db, healthy({}, { "command -v jq": { exit: 1 } })).call("POST", `${SERVER}/validate`);
      expect([r.status, r.body.error?.message]).toEqual([501, SERVER_CONNECTION_MESSAGES.installUnavailable]);
      expect((await server(db)).is_validating).toBe(false);
    });
  });
});
