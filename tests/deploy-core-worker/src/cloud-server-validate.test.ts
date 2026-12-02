// DP-160: ValidateNewCloudServerJob — a cloud server Freeploy just created is validated once its provider says it runs,
// it has its address and SSH works, every 30 seconds and 40 times at most (servers/cloud-validate.ts), as a "cloud"
// instance of the server's Workflow; the console's submit and /api/v1's instant_validate start it once the row is
// committed. Over the API goldens' fixture (PGlite, row-level security on) with a fake provider fetch: the provider's
// requests, the status and address written back, the host key forgotten, the give-up message. The SSH validation itself
// is DP-126/128's (server-connection.test.ts); here it is a spy.
import "@deploy-core-worker/router";
import type { SqlExecutor, TransactionalSqlExecutor } from "@saas/db/hyperdrive";
import { apiRows, withOrg } from "@saas/db/deploy";
import type { Env } from "@deploy-core-worker/env";
import { handleApiV1, type ApiV1Runners } from "@deploy-core-worker/api-v1/handler";
import { handleCloudServerCreate } from "@deploy-core-worker/handlers/cloud-server-create";
import {
  CLOUD_VALIDATE_MESSAGES,
  cloudValidationDispatcherOf,
  refreshCloudProviderState,
  runCloudValidateJob,
  sqlCloudValidateStore,
  validateNewCloudServerAttempt,
  VALIDATE_NEW_CLOUD_SERVER,
  type CloudServerRow,
  type CloudValidateStore,
} from "@deploy-core-worker/servers/cloud-validate";
import { phpJsonDecode, type ProviderClient } from "@deploy-core-worker/api-v1/cloud-providers";
import { API_V1_HEADERS } from "@saas/contracts/coolify-api";
import { fixtureDatabase, ORG_UUID, TEST_KEK, type FixtureDatabase } from "./api-v1-database.js";

const ORG1 = ORG_UUID[1]!;
const ORG_PUBLIC = "org_" + "0".repeat(31) + "a";
const HETZNER = "c1paritycloudhetzner0001";
const KEY = "k1parityprivatekey000001";
const KEY_A = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";

let fixture: FixtureDatabase;
beforeAll(async () => {
  fixture = await fixtureDatabase();
}, 120_000);
afterAll(async () => fixture?.pg.close());

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const answering = (body: unknown) => ({ fetch: async () => json(body) }) as unknown as Fetcher;

/** A provider: answers by method and URL, records the paths and the token each request carried. */
function provider(routes: Array<[string, RegExp, unknown | (() => Response)]>) {
  const sent: string[] = [];
  const auth: Array<string | null> = [];
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const method = (init?.method ?? "GET").toUpperCase();
    sent.push(`${method} ${url.replace(/^https:\/\/[^/]+/, "")}`);
    auth.push(new Headers(init?.headers).get("authorization"));
    for (const [m, re, answer] of routes) if (m === method && re.test(url)) return typeof answer === "function" ? (answer as () => Response)() : json(answer);
    return json({ error: { code: "not_found", message: "Not Found" } }, 404);
  };
  return { fetch, sent, auth };
}

const sql = (db: TransactionalSqlExecutor, text: string, params: unknown[] = []) => withOrg(db, ORG1, async (tx: SqlExecutor) => (await tx.execute<Record<string, unknown>>(text, params)).rows);

/** The fixture's server 1 as a Hetzner server that was just made: a placeholder address, not validated yet. */
async function newHetznerServer(db: TransactionalSqlExecutor, ip = "1.2.3.4"): Promise<void> {
  await sql(db, "UPDATE deploy.servers SET ip = $1, cloud_provider_token_id = 1, hetzner_server_id = 4242, hetzner_server_status = 'initializing', is_validating = false WHERE id = 1", [ip]);
  await sql(db, `UPDATE deploy.server_settings SET is_reachable = false, is_usable = false, ssh_host_key = '${KEY_A}', ssh_host_key_source = 'tofu' WHERE server_id = 1`);
}

/** sqlCloudValidateStore() on the fixture, with the SSH check and the validation as spies. */
function storeOf(db: TransactionalSqlExecutor, net: ReturnType<typeof provider>, connects = true) {
  const validations: number[] = [];
  const store = (): CloudValidateStore => ({
    ...sqlCloudValidateStore({ execute: (text, params) => withOrg(db, ORG1, (tx) => tx.execute(text, params)) } as SqlExecutor, ORG1, { DEPLOY_ENCRYPTION_KEY: TEST_KEK } as Env, 1, { fetch: net.fetch, sleep: async () => undefined }),
    connects: async () => connects,
    validateAndInstall: async () => void validations.push(1),
  });
  return { store, validations };
}

describe("ValidateNewCloudServerJob over the fixture's rows", () => {
  it("a running Hetzner server: its status and address written back, the old host key forgotten, then ValidateAndInstallServerJob", async () => {
    await fixture.inCase(async (db) => {
      await newHetznerServer(db);
      const net = provider([["GET", /\/v1\/servers\/4242$/, { server: { id: 4242, status: "running", public_net: { ipv4: { ip: "203.0.113.9" }, ipv6: { ip: "2001:db8::/64" } } } }]]);
      const t = storeOf(db, net);
      expect(await validateNewCloudServerAttempt(t.store(), 1)).toBe("done");
      expect(net.sent).toEqual(["GET /v1/servers/4242"]);
      // The token is decrypted for the request only.
      expect(net.auth[0]).toMatch(/^Bearer \S+/);
      expect(t.validations).toEqual([1]);
      expect(await sql(db, "SELECT s.ip, s.hetzner_server_status, ss.ssh_host_key, ss.ssh_host_key_source FROM deploy.servers s JOIN deploy.server_settings ss ON ss.server_id = s.id WHERE s.id = 1")).toEqual([
        { ip: "203.0.113.9", hetzner_server_status: "running", ssh_host_key: null, ssh_host_key_source: null },
      ]);
    });
  });

  it("an address already set is kept; a server still starting waits; the last attempt gives up in the validation logs", async () => {
    await fixture.inCase(async (db) => {
      await newHetznerServer(db, "203.0.113.50");
      const net = provider([["GET", /\/v1\/servers\/4242$/, { server: { id: 4242, status: "starting", public_net: { ipv4: { ip: "203.0.113.9" } } } }]]);
      const t = storeOf(db, net);
      expect(await validateNewCloudServerAttempt(t.store(), 1)).toBe("wait");
      expect(await validateNewCloudServerAttempt(t.store(), VALIDATE_NEW_CLOUD_SERVER.maxAttempts)).toBe("done");
      expect(t.validations).toEqual([]);
      expect(await sql(db, "SELECT ip, hetzner_server_status, validation_logs FROM deploy.servers WHERE id = 1")).toEqual([{ ip: "203.0.113.50", hetzner_server_status: "starting", validation_logs: CLOUD_VALIDATE_MESSAGES.gaveUp }]);
      expect(CLOUD_VALIDATE_MESSAGES.gaveUp).toBe("The server did not start or accept SSH connections within 20 minutes after it was created. Validate it manually.");
    });
  });

  it("running but SSH refused, or the provider failing: wait; a server being validated or functional: nothing asked", async () => {
    await fixture.inCase(async (db) => {
      await newHetznerServer(db);
      const running = provider([["GET", /\/v1\/servers\/4242$/, { server: { status: "running", public_net: { ipv4: { ip: "203.0.113.9" } } } }]]);
      expect(await validateNewCloudServerAttempt(storeOf(db, running, false).store(), 1)).toBe("wait");
      const failing = provider([["GET", /\/v1\/servers\/4242$/, () => json({ error: { code: "server_error", message: "boom" } }, 500)]]);
      expect(await validateNewCloudServerAttempt(storeOf(db, failing).store(), 2)).toBe("wait");
      await sql(db, "UPDATE deploy.servers SET is_validating = true WHERE id = 1");
      const idle = provider([]);
      expect(await validateNewCloudServerAttempt(storeOf(db, idle).store(), 3)).toBe("done");
      await sql(db, "UPDATE deploy.servers SET is_validating = false WHERE id = 1");
      await sql(db, "UPDATE deploy.server_settings SET is_reachable = true, is_usable = true WHERE server_id = 1");
      expect(await validateNewCloudServerAttempt(storeOf(db, idle).store(), 4)).toBe("done");
      expect(idle.sent).toEqual([]);
    });
  });
});

/** refreshCloudProviderState() of a row, with a provider client that answers one GET. */
function fakeStore(answer: unknown | Error, extra: Partial<CloudServerRow>) {
  const saved: Array<[string, unknown]> = [];
  const asked: string[] = [];
  const row = { id: 1, uuid: "s", ip: "1.2.3.4", server_metadata: null, is_validating: false, hetzner_server_id: null, hetzner_server_status: null, vultr_instance_id: null, vultr_instance_status: null, digitalocean_droplet_id: null, digitalocean_droplet_status: null, hostinger_virtual_machine_id: null, hostinger_virtual_machine_status: null, is_reachable: false, is_usable: false, force_disabled: false, token_provider: null, token_secret: "x", ...extra } as CloudServerRow;
  const client: ProviderClient = {
    request: async (_m, endpoint) => {
      asked.push(endpoint);
      if (answer instanceof Error) throw answer;
      // As the clients answer: the JSON decoded as PHP decodes it.
      return phpJsonDecode(JSON.stringify(answer));
    },
  };
  const store: CloudValidateStore = {
    load: async () => row,
    saveStatus: async (column, status) => void saved.push([column, status]),
    backfillIp: async (ip) => saved.push(["ip", ip]) > 0,
    client: async () => client,
    connects: async () => true,
    validateAndInstall: async () => undefined,
    giveUp: async () => undefined,
  };
  return { store, row, saved, asked };
}

describe("refreshCloudProviderState() for the four providers", () => {
  it("Vultr: a stopped power status is 'stopped'; its main IP; a 404 is 'deleted'", async () => {
    const { CloudProviderApiError } = await import("@deploy-core-worker/api-v1/cloud-providers");
    const a = fakeStore({ instance: { status: "active", power_status: "running", main_ip: "203.0.113.4", v6_main_ip: "::" } }, { token_provider: "vultr", vultr_instance_id: "abc/1" });
    expect(await refreshCloudProviderState(a.store, a.row)).toBe("active");
    expect(a.asked).toEqual(["/instances/abc%2F1"]);
    expect(a.saved).toEqual([["vultr_instance_status", "active"], ["ip", "203.0.113.4"]]);
    const b = fakeStore({ instance: { status: "active", power_status: "stopped", main_ip: "0.0.0.0" } }, { token_provider: "vultr", vultr_instance_id: "x", vultr_instance_status: "stopped" });
    expect(await refreshCloudProviderState(b.store, b.row)).toBe("stopped");
    expect(b.saved).toEqual([]);
    const c = fakeStore(new CloudProviderApiError("Vultr", 404), { token_provider: "vultr", vultr_instance_id: "x" });
    expect(await refreshCloudProviderState(c.store, c.row)).toBe("deleted");
    expect(c.saved).toEqual([["vultr_instance_status", "deleted"]]);
  });

  it("DigitalOcean: the status always written, the public v4 network's address; Hostinger: its state and first address", async () => {
    const d = fakeStore({ droplet: { status: "active", networks: { v4: [{ type: "private", ip_address: "10.0.0.2" }, { type: "public", ip_address: "203.0.113.5" }] } } }, { token_provider: "digitalocean", digitalocean_droplet_id: "77", digitalocean_droplet_status: "active" });
    expect(await refreshCloudProviderState(d.store, d.row)).toBe("active");
    expect(d.asked).toEqual(["/droplets/77"]);
    expect(d.saved).toEqual([["digitalocean_droplet_status", "active"], ["ip", "203.0.113.5"]]);
    const h = fakeStore({ id: 9, state: "running", ipv4: [{ address: "203.0.113.6" }] }, { token_provider: "hostinger", hostinger_virtual_machine_id: "9" });
    expect(await refreshCloudProviderState(h.store, h.row)).toBe("running");
    expect(h.asked).toEqual(["/api/vps/v1/virtual-machines/9"]);
    expect(h.saved).toEqual([["hostinger_virtual_machine_status", "running"], ["ip", "203.0.113.6"]]);
  });

  it("a server transferred away keeps its stored status; no token or no id asks nothing", async () => {
    const t = fakeStore({}, { token_provider: "hetzner", hetzner_server_id: 1, hetzner_server_status: "running", server_metadata: { transfer: { status: "transferred" } } });
    expect(await refreshCloudProviderState(t.store, t.row)).toBe("running");
    expect(t.asked).toEqual([]);
    const none = fakeStore({}, { token_provider: null });
    expect(await refreshCloudProviderState(none.store, none.row)).toBeNull();
    expect(none.asked).toEqual([]);
    const noId = fakeStore({}, { token_provider: "hetzner" });
    expect(await refreshCloudProviderState(noId.store, noId.row)).toBeNull();
    expect(noId.asked).toEqual([]);
  });
});

describe("the Workflow's steps", () => {
  it("one step an attempt, 30 seconds between, 40 attempts at most", async () => {
    const log: string[] = [];
    const steps = { do: async <T>(name: string, fn: () => Promise<T>) => (log.push(name), fn()), sleep: async (name: string, s: number) => void log.push(`${name} ${s}s`) };
    await runCloudValidateJob(steps, async (n) => (n === 3 ? "done" : "wait"));
    expect(log).toEqual(["attempt 1", "wait 1 30s", "attempt 2", "wait 2 30s", "attempt 3"]);
    let attempts = 0;
    await runCloudValidateJob(steps, async () => (attempts++, "wait"));
    expect(attempts).toBe(40);
  });

  it("the dispatcher needs both bindings and starts a 'cloud' instance", async () => {
    const created: unknown[] = [];
    const workflow = { create: async (o: unknown) => void created.push(o) };
    expect(cloudValidationDispatcherOf(ORG1, { SERVER_INSTALL_WORKFLOW: workflow } as Env)).toBeUndefined();
    await cloudValidationDispatcherOf(ORG1, { SERVER_INSTALL_WORKFLOW: workflow, SSH_SESSION: {} } as unknown as Env)!({ id: 7, uuid: "srv-uuid" });
    expect(created).toEqual([{ id: expect.stringMatching(/^cloud-srv-uuid-\d+$/), params: { kind: "cloud", orgId: ORG1, serverId: "7" } }]);
  });
});

describe("where it is started", () => {
  const HETZNER_ROUTES: Array<[string, RegExp, unknown]> = [
    ["GET", /\/v1\/server_types\?/, { server_types: [{ name: "cx22", architecture: "x86", locations: [{ name: "fsn1", available: true, deprecation: null }] }], meta: { pagination: { next_page: null } } }],
    ["GET", /\/v1\/ssh_keys\?/, { ssh_keys: [], meta: { pagination: { next_page: null } } }],
    ["POST", /\/v1\/ssh_keys$/, { ssh_key: { id: 77 } }],
    ["POST", /\/v1\/servers$/, { server: { id: 4242, status: "initializing", public_net: { ipv4: { ip: "203.0.113.7" } } } }],
  ];

  it("the console's submit: the server's page, and the job once the row is committed", async () => {
    await fixture.inCase(async (db) => {
      const net = provider(HETZNER_ROUTES);
      const env = { ENVIRONMENT: "test", DEPLOY_ENCRYPTION_KEY: TEST_KEK, PLATFORM_DB: { connectionString: "postgres://unused" }, MEMBERSHIP_WORKER: answering({ data: { memberships: [] } }), POLICY_WORKER: answering({ data: { decision: "allow", allow: true } }) } as unknown as Env;
      const started: Array<{ uuid: string; committed: number }> = [];
      const body = {
        server_name: "Cloud-1",
        selected_location: "fsn1",
        selected_server_type: "cx22",
        selected_image: "3",
        private_key_id: KEY,
        selectedHetznerSshKeyIds: [],
        selectedHetznerFirewallIds: [],
        selectedHetznerNetworkIds: [],
        enable_ipv4: true,
        enable_ipv6: false,
        enable_backups: false,
        show_cloud_init_script: false,
        cloud_init_script: null,
        save_cloud_init_script: false,
        cloud_init_script_name: null,
        selected_cloud_init_script_id: null,
        scan_images: "off",
      };
      const res = await handleCloudServerCreate(env, "req_1", { subjectId: "usr_1", subjectType: "user" }, ORG1, "org_x", ["hetzner", HETZNER], new Request("https://x", { method: "POST", body: JSON.stringify(body) }), {
        runner: (_e, orgId, fn) => withOrg(db, orgId, fn),
        providers: { fetch: net.fetch, sleep: async () => undefined },
        randomName: () => "random",
        validate: async (server) => void started.push({ uuid: server.uuid, committed: (await sql(db, "SELECT 1 FROM deploy.servers WHERE id = $1", [server.id])).length }),
      });
      const r = (await res.json()) as { data: { uuid: string; redirect: string } };
      expect(res.status).toBe(200);
      expect(r.data.redirect).toBe(`/server/${r.data.uuid}`);
      expect(started).toEqual([{ uuid: r.data.uuid, committed: 1 }]);
    });
  });

  it("/api/v1's instant_validate: 201 as Coolify answers, and a 'cloud' instance of the server's Workflow", async () => {
    await fixture.inCase(async (db) => {
      const net = provider(HETZNER_ROUTES);
      const created: Array<{ params: Record<string, unknown> }> = [];
      const env = {
        ENVIRONMENT: "test",
        DEPLOY_ENCRYPTION_KEY: TEST_KEK,
        MEMBERSHIP_WORKER: answering({ data: { memberships: [] } }),
        POLICY_WORKER: answering({ data: { decision: "allow", allow: true } }),
        SSH_SESSION: {},
        SERVER_INSTALL_WORKFLOW: { create: async (o: { params: Record<string, unknown> }) => void created.push(o) },
      } as unknown as Env;
      const runners: Partial<ApiV1Runners> = {
        sql: (_e, _o, fn) => withOrg(db, ORG1, fn),
        rows: (_e, _o, fn) => withOrg(db, ORG1, (tx) => fn((table, where, params) => apiRows(tx, table, where ?? null, params ?? []))),
        allows: async () => true,
        org: async () => ({ id: ORG_PUBLIC, name: "Parity Team", createdAt: "2026-01-01T00:00:00.000Z" }),
        providers: { fetch: net.fetch, sleep: async () => undefined },
      };
      const path = "/servers/hetzner";
      const headers = new Headers({ [API_V1_HEADERS.org]: ORG_PUBLIC, [API_V1_HEADERS.user]: `usr_${"1".padStart(32, "0")}`, [API_V1_HEADERS.abilities]: "root", [API_V1_HEADERS.canReadSensitive]: "1", "content-type": "application/json" });
      const body = { cloud_provider_token_uuid: HETZNER, location: "fsn1", server_type: "cx22", image: 3, name: "Web-1", private_key_uuid: KEY, instant_validate: true };
      const req = new Request(`https://deploy-core.internal/v1/internal/api-v1/${ORG_PUBLIC}${path}`, { method: "POST", headers, body: JSON.stringify(body) });
      const res = await handleApiV1(req, env, "req_1", { subjectId: `usr_${"1".padStart(32, "0")}`, subjectType: "user" }, ORG1, ORG_PUBLIC, path, runners);
      const answer = (await res.json()) as { uuid: string };
      expect(res.status).toBe(201);
      const [server] = await sql(db, "SELECT id::text AS id FROM deploy.servers WHERE uuid = $1", [answer.uuid]);
      expect(created.map((c) => c.params)).toEqual([{ kind: "cloud", orgId: ORG1, serverId: server!.id }]);
    });
  });
});
