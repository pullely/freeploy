// DP-207: the rows of a deployment to an application's additional servers, against a real Postgres with the deploy
// schema at head: the server and network a deployment runs on (findDeploymentServer), the deployment queued with its
// parent, the two cache entries of a deployment to several servers (migration 860), and the pivot's status — each
// confined to the org by row-level security.
import type { PGlite } from "@electric-sql/pglite";
import {
  withOrg,
  insertPrivateKey,
  insertServer,
  listServerDestinations,
  findDeploymentServer,
  isAdditionalServerOf,
  enqueueDeployment,
  listChildDeployments,
  putMultiServerDeploymentQueued,
  multiServerDeploymentQueued,
  claimMultiServerDeploymentNotified,
  updateAdditionalServerStatus,
} from "@saas/db/deploy";
import type { TransactionalSqlExecutor } from "@saas/db/hyperdrive";
import { deployDatabase, executor } from "./deploy-schema.js";

const A = "00000000-0000-4000-8000-00000000000a";
const B = "00000000-0000-4000-8000-00000000000b";

let db: PGlite;
let ex: TransactionalSqlExecutor;
const servers: Record<string, { id: string; destination: string }> = {};

async function server(org: string, tag: string): Promise<void> {
  await withOrg(ex, org, async (tx) => {
    const key = await insertPrivateKey(tx, { orgId: org, uuid: `key${tag}`, name: "key", description: null, privateKey: "fp1:fake", fingerprint: null });
    const made = await insertServer(tx, {
      orgId: org, uuid: `srv${tag}`, name: `server-${tag}`, description: null, ip: "203.0.113.10", user: "deploy", port: 2222, privateKeyId: key.id,
      proxy: { type: "CADDY" }, serverRole: "deployment", imageScanEnabled: false, defaultDestinationUuid: `dst${tag}`,
    });
    await tx.execute("UPDATE deploy.server_settings SET is_reachable = true, is_usable = true, docker_version = '27.0.3' WHERE server_id = $1", [made.id]);
    servers[tag] = { id: String(made.id), destination: String((await listServerDestinations(tx, made.id))[0]!.id) };
  });
}

beforeAll(async () => {
  db = await deployDatabase();
  ex = executor(db);
  await server(A, "a");
  await server(B, "b");
}, 120_000);
afterAll(async () => db?.close());

describe("findDeploymentServer()", () => {
  it("reads the server a deployment runs on, with its network of the deployment's destination", async () => {
    const found = await withOrg(ex, A, (tx) => findDeploymentServer(tx, servers.a!.id, servers.a!.destination));
    expect(found).toMatchObject({
      server_id: Number(servers.a!.id),
      server_uuid: "srva",
      server_name: "server-a",
      server_ip: "203.0.113.10",
      server_user: "deploy",
      server_port: 2222,
      server_is_reachable: true,
      server_is_usable: true,
      server_docker_version: "27.0.3",
      server_role: "deployment",
      destination_id: Number(servers.a!.destination),
      destination_network: "coolify",
    });
    expect((found!.server_proxy as { type: string }).type).toBe("CADDY");
    // Without a destination, or with one of another server: the server alone.
    expect(await withOrg(ex, A, (tx) => findDeploymentServer(tx, servers.a!.id, null))).toMatchObject({ server_name: "server-a", destination_id: null, destination_network: null });
    expect(await withOrg(ex, A, (tx) => findDeploymentServer(tx, servers.a!.id, "999999"))).toMatchObject({ destination_id: null });
  });

  it("finds no server of another org", async () => {
    expect(await withOrg(ex, A, (tx) => findDeploymentServer(tx, servers.b!.id, servers.b!.destination))).toBeNull();
    expect(await withOrg(ex, A, (tx) => findDeploymentServer(tx, "not-a-number", null))).toBeNull();
  });
});

describe("the additional destinations' pivot", () => {
  it("knows an application's additional server and keeps its status there", async () => {
    await withOrg(ex, A, async (tx) => {
      await tx.execute("INSERT INTO deploy.additional_destinations (application_id, server_id, standalone_docker_id, org_id) VALUES (7, $1, $2, $3)", [servers.a!.id, servers.a!.destination, A]);
      expect(await isAdditionalServerOf(tx, 7, servers.a!.id)).toBe(true);
      expect(await isAdditionalServerOf(tx, 8, servers.a!.id)).toBe(false);
      await updateAdditionalServerStatus(tx, 7, servers.a!.id, "running:healthy");
      const rows = await tx.execute<{ status: string }>("SELECT status FROM deploy.additional_destinations WHERE application_id = 7");
      expect(rows.rows).toEqual([{ status: "running:healthy" }]);
    });
    // Another org sees nothing of it.
    expect(await withOrg(ex, B, (tx) => isAdditionalServerOf(tx, 7, servers.a!.id))).toBe(false);
  });
});

describe("a deployment to several servers", () => {
  it("queues the deployment of an additional server with its parent, started at once", async () => {
    const result = await withOrg(ex, A, (tx) =>
      enqueueDeployment(tx, {
        orgId: A, applicationId: 7, applicationName: "app", serverId: servers.a!.id, serverName: "server-a", destinationId: servers.a!.destination,
        deploymentUuid: "child1", deploymentUrl: "/project/p/environment/e/application/a/deployment/child1", commit: "abc", noQuestionsAsked: true, parentDeploymentUuid: "parent1",
      }),
    );
    expect(result).toMatchObject({ status: "queued", started: true, deployment: { parent_deployment_uuid: "parent1", status: "in_progress" } });
    expect(await withOrg(ex, A, (tx) => listChildDeployments(tx, "parent1"))).toEqual([{ deployment_uuid: "child1", status: "in_progress" }]);
    expect(await withOrg(ex, B, (tx) => listChildDeployments(tx, "parent1"))).toEqual([]);
  });

  it("keeps Coolify's two cache entries: queued for a day, notified only once", async () => {
    await withOrg(ex, A, async (tx) => {
      expect(await multiServerDeploymentQueued(tx, "parent1")).toBe(false);
      await putMultiServerDeploymentQueued(tx, "parent1");
      await putMultiServerDeploymentQueued(tx, "parent1");
      expect(await multiServerDeploymentQueued(tx, "parent1")).toBe(true);
      expect(await claimMultiServerDeploymentNotified(tx, "parent1")).toBe(true);
      expect(await claimMultiServerDeploymentNotified(tx, "parent1")).toBe(false);
      // An entry past its day is none, and can be added again.
      await tx.execute("UPDATE deploy.multi_server_deployments SET expires_at = now() - interval '1 second' WHERE parent_deployment_uuid = 'parent1'");
      expect(await multiServerDeploymentQueued(tx, "parent1")).toBe(false);
      expect(await claimMultiServerDeploymentNotified(tx, "parent1")).toBe(true);
    });
    // The entries are the org's.
    expect(await withOrg(ex, B, (tx) => claimMultiServerDeploymentNotified(tx, "parent1"))).toBe(true);
    expect(await withOrg(ex, B, (tx) => multiServerDeploymentQueued(tx, "parent1"))).toBe(false);
  });
});
