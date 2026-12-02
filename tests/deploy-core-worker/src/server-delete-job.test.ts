// DP-169: the API's forced delete of a server with resources — DeleteServer queued on the server's Workflow, then each
// resource's DeleteResourceJob and the server's rows, over the API fixture's database (PGlite) and a fake SSH executor.
import { handleApiV1, type ApiV1Runners } from "@deploy-core-worker/api-v1/handler";
import type { Env } from "@deploy-core-worker/env";
import type { ExecutorFetch } from "@deploy-core-worker/executor";
import type { DeploymentJobDeps } from "@deploy-core-worker/deployments/job";
import { runDeleteServerJob, type DeleteServerParams } from "@deploy-core-worker/servers/delete-server-job";
import { CLOUD_TOKEN_SQL } from "@deploy-core-worker/servers/delete-from-provider";
import { apiRows, withOrg } from "@saas/db/deploy";
import type { TransactionalSqlExecutor } from "@saas/db/hyperdrive";
import { API_V1_HEADERS } from "@saas/contracts/coolify-api";
import { CASES, type FixtureToken } from "./api-v1-goldens.js";
import { fixtureDatabase, ORG_UUID, TEST_KEK, type FixtureDatabase } from "./api-v1-database.js";

const ORG_PUBLIC = "org_" + "0".repeat(31) + "a";
const ORG = ORG_UUID[1]!;
const S_MAIN = "s1parityserveruuid000001";
const tokenOf = (key: string): FixtureToken => CASES.fixture.tokens.find((t) => t.key === key)!;
const userPublic = (id: number) => `usr_${String(id).padStart(32, "0")}`;

let fixture: FixtureDatabase;
beforeAll(async () => {
  fixture = await fixtureDatabase();
}, 120_000);
afterAll(async () => fixture?.pg.close());

const query = (db: TransactionalSqlExecutor, sql: string) =>
  withOrg(db, ORG, async (tx) => {
    await tx.execute("SET LOCAL search_path TO deploy");
    return (await tx.execute(sql)).rows as Array<Record<string, unknown>>;
  });

function runners(db: TransactionalSqlExecutor): Partial<ApiV1Runners> {
  return {
    sql: (_e, _o, fn) => withOrg(db, ORG, fn),
    rows: (_e, _o, fn) => withOrg(db, ORG, (tx) => fn((table, where, params) => apiRows(tx, table, where ?? null, params ?? []))),
    allows: async () => true,
    org: async () => ({ id: ORG_PUBLIC, name: "Parity Team", createdAt: "2026-01-01T00:00:00.000Z" }),
  };
}

async function api(env: Env, db: TransactionalSqlExecutor, method: string, apiPath: string) {
  // api-edge forwards the path after /api/v1.
  const path = apiPath.replace(/^\/api\/v1/, "");
  const t = tokenOf("root");
  const headers = new Headers({ [API_V1_HEADERS.org]: ORG_PUBLIC, [API_V1_HEADERS.user]: userPublic(t.user), [API_V1_HEADERS.abilities]: t.abilities.join(","), [API_V1_HEADERS.canReadSensitive]: "1" });
  const req = new Request(`https://deploy-core.internal/v1/internal/api-v1/${ORG_PUBLIC}${path}`, { method, headers });
  const res = await handleApiV1(req, env, "req_test", { subjectId: userPublic(t.user), subjectType: "user" }, ORG, ORG_PUBLIC, path.split("?")[0]!, runners(db));
  return { status: res.status, json: JSON.parse(await res.text()) as Record<string, unknown> };
}

/** Every command answers with success. */
function fakeServer() {
  const scripts: string[] = [];
  const fetch: ExecutorFetch = async (_path, init) => {
    scripts.push((JSON.parse(init.body) as { commands: string[] }).commands.join("\n"));
    return new Response(JSON.stringify({ t: "exit", code: 0 }) + "\n");
  };
  return { fetch, scripts };
}

function boundEnv() {
  const created: Array<{ id: string; params: DeleteServerParams }> = [];
  const env = {
    ENVIRONMENT: "test",
    DEPLOY_ENCRYPTION_KEY: TEST_KEK,
    SSH_SESSION: {},
    DEPLOYMENT_WORKFLOW: { create: async () => undefined },
    SERVER_INSTALL_WORKFLOW: { create: async (o: { id: string; params: DeleteServerParams }) => void created.push(o) },
  } as unknown as Env;
  return { env, created };
}

function jobDeps(db: TransactionalSqlExecutor, fetch: ExecutorFetch): DeploymentJobDeps {
  return { db: () => ({ ...db, dispose: async () => undefined }) as TransactionalSqlExecutor & { dispose(): Promise<void> }, executorFetch: () => fetch, secret: TEST_KEK, dispatch: async () => undefined };
}

const steps = () => {
  const names: string[] = [];
  return { names, do: async (name: string, fn: () => Promise<string>) => (names.push(name), fn()), sleep: async () => undefined };
};

const counts = async (db: TransactionalSqlExecutor) =>
  (
    await query(
      db,
      `select (select count(*) from servers where uuid = '${S_MAIN}')::int as servers, (select count(*) from applications a join standalone_dockers d on d.id = a.destination_id join servers s on s.id = d.server_id where s.uuid = '${S_MAIN}' and a.deleted_at is null)::int as applications`,
    )
  )[0]!;

describe("DELETE /api/v1/servers/{uuid}?force=true (DeleteServer)", () => {
  it("queues DeleteServer with the server's primary resources and answers Coolify's message", async () => {
    await fixture.inCase(async (db) => {
      const { env, created } = boundEnv();
      const r = await api(env, db, "DELETE", `/api/v1/servers/${S_MAIN}?force=true`);
      expect([r.status, r.json]).toEqual([200, { message: "Server deleted." }]);
      expect(created).toHaveLength(1);
      const params = created[0]!.params;
      expect(params).toMatchObject({ kind: "delete-server", orgId: ORG, removeFromServer: true });
      expect(params.resources.length).toBeGreaterThan(0);
      expect(new Set(params.resources.map((x) => x.type))).toContain("application");
      // Nothing is deleted before the job runs.
      expect((await counts(db)).servers).toBe(1);
    });
  });

  it("the job deletes each resource (from Freeploy only, when asked), then the server", async () => {
    await fixture.inCase(async (db) => {
      const { env, created } = boundEnv();
      expect((await api(env, db, "DELETE", `/api/v1/servers/${S_MAIN}?force=true&remove_resources_from_server=false`)).status).toBe(200);
      const params = created[0]!.params;
      expect(params.removeFromServer).toBe(false);
      const server = fakeServer();
      const s = steps();
      expect(await runDeleteServerJob(s, jobDeps(db, server.fetch), params)).toEqual({ deleted: true, failed: [] });
      // Rows only: nothing ran on the server.
      expect(server.scripts).toEqual([]);
      expect(await counts(db)).toEqual({ servers: 0, applications: 0 });
      // One step name per resource and step.
      expect(new Set(s.names).size).toBe(s.names.length);
    });
  });

  it("with the resources removed from the server, each DeleteResourceJob runs its commands there", async () => {
    await fixture.inCase(async (db) => {
      await query(db, `update server_settings set is_reachable = true, is_usable = true, force_disabled = false where server_id = (select id from servers where uuid = '${S_MAIN}')`);
      const { env, created } = boundEnv();
      expect((await api(env, db, "DELETE", `/api/v1/servers/${S_MAIN}?force=true`)).status).toBe(200);
      const server = fakeServer();
      const s = steps();
      const result = await runDeleteServerJob(s, jobDeps(db, server.fetch), created[0]!.params);
      expect(result).toEqual({ deleted: true, failed: [] });
      expect(server.scripts.length).toBeGreaterThan(0);
      expect(await counts(db)).toEqual({ servers: 0, applications: 0 });
      expect(new Set(s.names).size).toBe(s.names.length);
    });
  });

  it("DP-210: delete_from_provider queues DeleteServer with the cloud server; the job deletes it at Hetzner after the resources, then the rows", async () => {
    await fixture.inCase(async (db) => {
      await query(db, `update servers set hetzner_server_id = 4242, cloud_provider_token_id = (select id from cloud_provider_tokens where uuid = 'c1paritycloudhetzner0001') where uuid = '${S_MAIN}'`);
      const { env, created } = boundEnv();
      const r = await api(env, db, "DELETE", `/api/v1/servers/${S_MAIN}?force=true&delete_from_provider=true`);
      expect([r.status, r.json]).toEqual([200, { message: "Server deleted." }]);
      const params = created[0]!.params;
      expect(params.cloud).toMatchObject({ hetzner: true, vultr: true, digitalocean: true, hostinger: false, hetznerServerId: 4242, vultrInstanceId: null, digitalOceanDropletId: null });
      const requests: string[] = [];
      const cloudDeps = () => ({
        token: async (provider: string) => (provider === "hetzner" ? "test-token" : null),
        net: {
          fetch: (async (url: RequestInfo | URL, init?: RequestInit) => {
            requests.push(`${init?.method} ${String(url)} ${new Headers(init?.headers).get("Authorization")}`);
            return new Response(null, { status: 204 });
          }) as typeof fetch,
          sleep: async () => undefined,
        },
        notifyHetznerFailed: async () => undefined,
      });
      const server = fakeServer();
      const s = steps();
      expect(await runDeleteServerJob(s, jobDeps(db, server.fetch), params, cloudDeps)).toEqual({ deleted: true, failed: [] });
      // A deleted cloud server takes its containers with it: the resources go from Freeploy only.
      expect(server.scripts).toEqual([]);
      expect(requests).toEqual(["DELETE https://api.hetzner.cloud/v1/servers/4242 Bearer test-token"]);
      expect(s.names).toContain("delete from hetzner");
      expect(await counts(db)).toEqual({ servers: 0, applications: 0 });
    });
  });

  it("DP-210: a Vultr failure ends the job before the server's rows go; the server's token is picked before the org's first", async () => {
    await fixture.inCase(async (db) => {
      await query(db, `update servers set vultr_instance_id = 'abc' where uuid = '${S_MAIN}'`);
      const { env, created } = boundEnv();
      expect((await api(env, db, "DELETE", `/api/v1/servers/${S_MAIN}?force=true&delete_from_provider=true`)).status).toBe(200);
      const cloudDeps = () => ({
        token: async () => "test-token",
        net: { fetch: (async () => new Response(JSON.stringify({ error: "Invalid instance-id." }), { status: 404 })) as unknown as typeof fetch, sleep: async () => undefined },
        notifyHetznerFailed: async () => undefined,
      });
      await expect(runDeleteServerJob(steps(), jobDeps(db, fakeServer().fetch), created[0]!.params, cloudDeps)).rejects.toThrow("Vultr API error: Invalid instance-id.");
      expect((await counts(db)).servers).toBe(1);
      // CLOUD_TOKEN_SQL: the given token when it is of the provider, else the first of the provider.
      const tokenOfRow = async (provider: string, id: string | null) =>
        (await withOrg(db, ORG, async (tx) => (await tx.execute<{ token: string }>(CLOUD_TOKEN_SQL, [provider, id])).rows[0]?.token ?? null)) as string | null;
      const ids = await query(db, "select id::text as id, provider, token from cloud_provider_tokens order by id");
      const firstHetzner = ids.find((t) => t.provider === "hetzner")!;
      expect(await tokenOfRow("hetzner", null)).toBe(firstHetzner.token);
      expect(await tokenOfRow("hetzner", String(ids.find((t) => t.provider === "vultr")!.id))).toBe(firstHetzner.token);
      expect(await tokenOfRow("vultr", String(ids.find((t) => t.provider === "vultr")!.id))).toBe(ids.find((t) => t.provider === "vultr")!.token);
    });
  });

  it("DP-210: a transferred server's archive goes with its resources' rows, nothing queued", async () => {
    await fixture.inCase(async (db) => {
      await query(db, `update servers set server_metadata = '{"transfer":{"status":"transferred"}}' where uuid = '${S_MAIN}'`);
      const { env, created } = boundEnv();
      const r = await api(env, db, "DELETE", `/api/v1/servers/${S_MAIN}`);
      expect([r.status, r.json]).toEqual([200, { message: "Server deleted." }]);
      expect(created).toEqual([]);
      expect(await counts(db)).toEqual({ servers: 0, applications: 0 });
    });
  });

  it("DP-207: stops the applications that use the server as an additional destination on it, and detaches them", async () => {
    await fixture.inCase(async (db) => {
      await query(db, `update server_settings set is_reachable = true, is_usable = true, force_disabled = false where server_id = (select id from servers where uuid = '${S_MAIN}')`);
      // An application of another server, also deployed to this one.
      const [other] = await query(db, `select a.id from applications a join standalone_dockers d on d.id = a.destination_id join servers s on s.id = d.server_id where s.uuid = '${S_MAIN}' and a.deleted_at is null order by a.id limit 1`);
      await query(db, `insert into servers (uuid, name, ip, "user", port, private_key_id, org_id) select 'srvother0000000000000001', 'other', '203.0.113.99', "user", port, private_key_id, org_id from servers where uuid = '${S_MAIN}'`);
      const [elsewhere] = await query(
        db,
        `insert into standalone_dockers (name, uuid, network, server_id, org_id) select 'other', 'dstother0000000000000001', 'coolify', s.id, s.org_id from servers s where s.uuid = 'srvother0000000000000001' returning id`,
      );
      expect(other).toBeDefined();
      expect(elsewhere).toBeDefined();
      await query(db, `update applications set destination_id = ${elsewhere!.id} where id = ${other!.id}`);
      await query(
        db,
        `insert into additional_destinations (application_id, server_id, standalone_docker_id, status, org_id) select ${other!.id}, s.id, d.id, 'running:healthy', s.org_id from servers s join standalone_dockers d on d.server_id = s.id where s.uuid = '${S_MAIN}' limit 1`,
      );
      const server = fakeServer();
      const { env, created } = boundEnv();
      const sshEnv = { ...env, SSH_SESSION: { idFromName: (n: string) => n, get: () => ({ fetch: (req: Request) => req.text().then((body) => server.fetch(new URL(req.url).pathname, { method: "POST", body, headers: {} })) }) } } as unknown as Env;
      const r = await api(sshEnv, db, "DELETE", `/api/v1/servers/${S_MAIN}?force=true`);
      expect([r.status, r.json]).toEqual([200, { message: "Server deleted." }]);
      expect(created).toHaveLength(1);
      // StopApplicationOneServer: its containers on this server looked for (none answered, so none stopped).
      expect(server.scripts.some((s) => s.includes("label=coolify.applicationUuid="))).toBe(true);
      expect(await query(db, `select count(*)::int as n from additional_destinations where application_id = ${other!.id}`)).toEqual([{ n: 0 }]);
    });
  });

  it("without the Workflows it keeps the 501", async () => {
    await fixture.inCase(async (db) => {
      const env = { ENVIRONMENT: "test", DEPLOY_ENCRYPTION_KEY: TEST_KEK } as unknown as Env;
      const r = await api(env, db, "DELETE", `/api/v1/servers/${S_MAIN}?force=true`);
      expect(r.status).toBe(501);
    });
  });
});
