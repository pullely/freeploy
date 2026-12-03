// DP-227: the console's server Delete page with its options (Delete::render() and Delete::delete()), on the API
// fixture's database: the checkboxes by what the server has, the refusals in Coolify's order, and what each option
// runs — DeleteServer queued with the resources and the cloud server, the SSH key removed over the SSH executor, the
// additional destinations detached, a transferred server's archive — with the 501s where the bindings are missing.
import type { Env } from "@deploy-core-worker/env";
import type { ExecutorFetch } from "@deploy-core-worker/executor";
import type { DeleteServerParams } from "@deploy-core-worker/servers/delete-server-job";
import { DELETE_PAGE_MESSAGES, deleteFromPage, deletePage } from "@deploy-core-worker/servers/delete-page";
import { handleServers, serverContext, type ServerRunner } from "@deploy-core-worker/handlers/servers";
import { withOrg } from "@saas/db/deploy";
import type { TransactionalSqlExecutor } from "@saas/db/hyperdrive";
import { fixtureDatabase, ORG_UUID, TEST_KEK, type FixtureDatabase } from "./api-v1-database.js";

const ORG = ORG_UUID[1]!;
const S_MAIN = "s1parityserveruuid000001";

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

/** Every command answers with success. */
function fakeServer() {
  const scripts: string[] = [];
  const fetch: ExecutorFetch = async (_path, init) => {
    scripts.push((JSON.parse(init.body) as { commands: string[] }).commands.join("\n"));
    return new Response(JSON.stringify({ t: "exit", code: 0 }) + "\n");
  };
  return { fetch, scripts };
}

function envOf(opts: { ssh?: ReturnType<typeof fakeServer>; workflows?: boolean } = {}) {
  const created: Array<{ id: string; params: DeleteServerParams }> = [];
  const ssh = opts.ssh;
  const env = {
    ENVIRONMENT: "test",
    DEPLOY_ENCRYPTION_KEY: TEST_KEK,
    ...(ssh ? { SSH_SESSION: { idFromName: (n: string) => n, get: () => ({ fetch: (req: Request) => req.text().then((body) => ssh.fetch(new URL(req.url).pathname, { method: "POST", body, headers: {} })) }) } } : {}),
    ...(opts.workflows
      ? { DEPLOYMENT_WORKFLOW: { create: async () => undefined }, SERVER_INSTALL_WORKFLOW: { create: async (o: { id: string; params: DeleteServerParams }) => void created.push(o) } }
      : {}),
  } as unknown as Env;
  return { env, created };
}

const page = (db: TransactionalSqlExecutor, uuid = S_MAIN) => withOrg(db, ORG, (tx) => deletePage(tx, uuid));
const remove = (db: TransactionalSqlExecutor, env: Env, actions: string[], uuid = S_MAIN) => withOrg(db, ORG, (tx) => deleteFromPage(tx, ORG, env, uuid, actions));
const serverCount = async (db: TransactionalSqlExecutor, uuid = S_MAIN) => (await query(db, `select count(*)::int as n from servers where uuid = '${uuid}'`))[0]!.n;

/** A second server of the org without resources, at a real address, with the main server's key. */
async function emptyServer(db: TransactionalSqlExecutor, extra: Record<string, string> = {}): Promise<string> {
  const uuid = "srvempty0000000000000001";
  const names = Object.keys(extra).map((k) => `, ${k}`).join("");
  const values = Object.values(extra).map((v) => `, ${v}`).join("");
  await query(db, `insert into servers (uuid, name, ip, "user", port, private_key_id, org_id${names}) select '${uuid}', 'empty', '203.0.113.7', "user", port, private_key_id, org_id${values} from servers where uuid = '${S_MAIN}'`);
  await query(db, `insert into server_settings (server_id, is_reachable, is_usable, force_disabled, org_id) select id, true, true, false, org_id from servers where uuid = '${uuid}'`);
  return uuid;
}

describe("the server Delete page's options (Delete::render)", () => {
  it("a server with resources offers Delete all resources (with their names) and the removal from the server, checked", async () => {
    await fixture.inCase(async (db) => {
      const p = (await page(db))!;
      expect(p.resourcesToDelete.length).toBeGreaterThan(0);
      expect(p.checkboxes.map((c) => [c.id, c.checked])).toEqual([
        ["force_delete_resources", false],
        ["remove_resources_from_server", true],
      ]);
      expect(p.checkboxes[0]!.label).toBe(`Delete all resources (${p.resourcesToDelete.length} total): ${p.resourcesToDelete.join(", ")}`);
      expect(p.checkboxes[0]!.defaultWarning).toBe("Server cannot be deleted while it has resources.");
      expect(p.isCoolifyHost).toBe(false);
      expect(await page(db, "nope")).toBeNull();
    });
  });

  it("a server without resources offers the SSH key, and each cloud provider it was created at", async () => {
    await fixture.inCase(async (db) => {
      const uuid = await emptyServer(db, { hetzner_server_id: "4242", hostinger_virtual_machine_id: "77" });
      const p = (await page(db, uuid))!;
      expect(p.checkboxes.map((c) => c.id)).toEqual(["remove_ssh_key", "delete_from_hetzner", "delete_from_hostinger"]);
      expect(p.checkboxes.find((c) => c.id === "delete_from_hostinger")!.defaultWarning).toBe("The VPS on Hostinger will NOT be deleted, and Hostinger will keep billing for it.");
      // A transferred server: nothing to choose.
      await query(db, `update servers set server_metadata = '{"transfer":{"status":"transferred"}}' where uuid = '${uuid}'`);
      expect((await page(db, uuid))!.checkboxes).toEqual([]);
    });
  });
});

describe("deleting from the page (Delete::delete)", () => {
  it("refuses a server with resources unless Delete all resources is selected; then queues DeleteServer with them", async () => {
    await fixture.inCase(async (db) => {
      const { env, created } = envOf({ ssh: fakeServer(), workflows: true });
      expect(await remove(db, env, [])).toEqual({ deleted: false, status: 422, message: DELETE_PAGE_MESSAGES.hasResources });
      expect(await remove(db, env, ["force_delete_resources"])).toEqual({ deleted: true });
      // Only the selected options: the containers stay on the server.
      expect(created[0]!.params).toMatchObject({ kind: "delete-server", orgId: ORG, removeFromServer: false, cloud: null });
      expect(created[0]!.params.resources.length).toBeGreaterThan(0);
      await remove(db, env, ["force_delete_resources", "remove_resources_from_server"]);
      expect(created[1]!.params.removeFromServer).toBe(true);
      // The job deletes the rows.
      expect(await serverCount(db)).toBe(1);
    });
  });

  it("without the Workflows a delete that needs DeleteServer answers 501 and nothing changes", async () => {
    await fixture.inCase(async (db) => {
      const { env } = envOf();
      expect(await remove(db, env, ["force_delete_resources"])).toEqual({ deleted: false, status: 501, message: DELETE_PAGE_MESSAGES.deleteServerUnavailable });
      expect(await serverCount(db)).toBe(1);
    });
  });

  it("a server without resources goes at once; at a cloud provider, DeleteServer deletes the selected one", async () => {
    await fixture.inCase(async (db) => {
      const uuid = await emptyServer(db, { hetzner_server_id: "99", vultr_instance_id: "'vx-1'" });
      const { env, created } = envOf({ workflows: true, ssh: fakeServer() });
      expect(await remove(db, env, ["delete_from_vultr"], uuid)).toEqual({ deleted: true });
      expect(created[0]!.params.cloud).toMatchObject({ hetzner: false, vultr: true, digitalocean: false, hostinger: false, hetznerServerId: 99, vultrInstanceId: "vx-1" });
      expect(await serverCount(db, uuid)).toBe(1);
      expect(await remove(db, env, [], uuid)).toEqual({ deleted: true });
      expect(await serverCount(db, uuid)).toBe(0);
    });
  });

  it("removes the SSH key over the SSH executor before the rows go; without it, 501 and the server stays", async () => {
    await fixture.inCase(async (db) => {
      const uuid = await emptyServer(db);
      const none = envOf();
      expect(await remove(db, none.env, ["remove_ssh_key"], uuid)).toEqual({ deleted: false, status: 501, message: DELETE_PAGE_MESSAGES.sshKeyUnavailable });
      expect(await serverCount(db, uuid)).toBe(1);
      // A user no other server of the key logs in as: the key is not kept for another server.
      await query(db, `update servers set "user" = 'deployer' where uuid = '${uuid}'`);
      const server = fakeServer();
      const { env } = envOf({ ssh: server });
      expect(await remove(db, env, ["remove_ssh_key"], uuid)).toEqual({ deleted: true });
      // AuthorizedKeys::remove() ran over the server's SshSession before the rows went.
      expect(server.scripts.some((s) => s.includes("authorized_keys"))).toBe(true);
      expect(await serverCount(db, uuid)).toBe(0);
    });
  });

  it("a server with resources refuses the SSH key removal first", async () => {
    await fixture.inCase(async (db) => {
      const { env } = envOf({ ssh: fakeServer(), workflows: true });
      expect(await remove(db, env, ["force_delete_resources", "remove_ssh_key"])).toEqual({ deleted: false, status: 422, message: DELETE_PAGE_MESSAGES.sshKeyResources });
    });
  });

  it("a transferred server: only this instance's records go, whatever was selected", async () => {
    await fixture.inCase(async (db) => {
      await query(db, `update servers set server_metadata = '{"transfer":{"status":"transferred"}}' where uuid = '${S_MAIN}'`);
      const { env, created } = envOf();
      expect(await remove(db, env, ["remove_ssh_key", "delete_from_hetzner"])).toEqual({ deleted: true });
      expect(created).toEqual([]);
      expect(await serverCount(db)).toBe(0);
    });
  });
});

describe("the console routes", () => {
  it("GET …/delete answers the page; DELETE …?actions= deletes with the options", async () => {
    await fixture.inCase(async (db) => {
      const json = (body: unknown) => new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
      const { env: base, created } = envOf({ ssh: fakeServer(), workflows: true });
      const env = {
        ...base,
        PLATFORM_DB: { connectionString: "postgres://unused" } as Hyperdrive,
        MEMBERSHIP_WORKER: { fetch: async () => json({ data: { memberships: [] } }) } as unknown as Fetcher,
        POLICY_WORKER: { fetch: async () => json({ data: { decision: "allow", allow: true } }) } as unknown as Fetcher,
      } as Env;
      const runner: ServerRunner = (e, orgId, fn) => withOrg(db, orgId, (tx) => fn(serverContext(tx, orgId, e)));
      // DP-244: the session's password confirmation, which Delete::delete() checks first.
      let confirmed = false;
      const confirmation = { twoStepConfirmationDisabled: async () => false, session: async () => ({ active: true, required: true, confirmed }) };
      const actor = { subjectId: "usr_1", subjectType: "user", sessionId: "ses_0123456789abcdef0123456789abcdef" };
      const call = async (method: string, path: string) => {
        const segments = path.split("?")[0]!.split("/").filter(Boolean);
        const res = await handleServers(env, "req_1", actor, ORG, segments, new Request(`https://x/v1/organizations/o/deploy/servers/${path}`, { method }), runner, undefined, undefined, confirmation);
        return { status: res.status, body: (await res.json()) as { data?: Record<string, unknown>; error?: { message: string } } };
      };
      const shown = await call("GET", `${S_MAIN}/delete`);
      expect([shown.status, (shown.body.data!.checkboxes as unknown[]).length]).toEqual([200, 2]);
      const unconfirmed = await call("DELETE", `${S_MAIN}?actions=force_delete_resources,remove_resources_from_server`);
      expect([unconfirmed.status, unconfirmed.body.error?.message]).toEqual([423, "Password confirmation required."]);
      expect(created).toHaveLength(0);
      confirmed = true;
      const refusedDelete = await call("DELETE", S_MAIN);
      expect([refusedDelete.status, refusedDelete.body.error?.message]).toEqual([422, DELETE_PAGE_MESSAGES.hasResources]);
      const deleted = await call("DELETE", `${S_MAIN}?actions=force_delete_resources,remove_resources_from_server`);
      expect([deleted.status, deleted.body.data]).toEqual([200, { deleted: true }]);
      expect(created).toHaveLength(1);
      expect((await call("GET", "nope0000000000000000000/delete")).status).toBe(404);
    });
  });
});
