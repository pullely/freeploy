// freeploy-mcp-server MC3 (mc3-lifecycle): deploy (by uuid) and cancel_deployment in deploy-core, against a real
// Postgres with the /api/v1 fixture — the cases of coollabsio/coolify@91b7e3e:tests/Feature/Mcp/{McpDeployQueueTest,
// McpDeployPullRequestIdRangeTest}.php and CancelDeployment's handle(), through POST /v1/internal/mcp/{org}/tools/{tool}.
// Where SSH_SESSION and DEPLOYMENT_WORKFLOW are bound, a deployment is queued as the API queues one, marked is_mcp, and
// handed to its Workflow once the tool's transaction has committed.
import "@deploy-core-worker/router";
import { handleMcpTool } from "@deploy-core-worker/mcp/native";
import { LIFECYCLE_MESSAGES } from "@deploy-core-worker/mcp/tools/lifecycle";
import { APPLICATION_SERVICE_MESSAGES } from "@deploy-core-worker/applications/service";
import type { Env } from "@deploy-core-worker/env";
import { withOrg } from "@saas/db/deploy";
import type { SqlExecutor, TransactionalSqlExecutor } from "@saas/db/hyperdrive";
import type { NativeToolResult } from "@saas/contracts/coolify-mcp";
import { fixtureDatabase, ORG_UUID, TEST_KEK, type FixtureDatabase } from "./api-v1-database.js";

const ORG = ORG_UUID[1]!;
const ORG_PUBLIC = "org_" + "0".repeat(31) + "a";
const GIT = "a2paritygitapp0000000002";

let fixture: FixtureDatabase;
beforeAll(async () => {
  fixture = await fixtureDatabase();
}, 120_000);
afterAll(async () => fixture?.pg.close());

const rows = async (db: TransactionalSqlExecutor, sql: string, params: unknown[] = []) => withOrg(db, ORG, async (tx: SqlExecutor) => (await tx.execute(sql, params)).rows as Array<Record<string, unknown>>);

/** A fake DEPLOYMENT_WORKFLOW: the instances it is asked to create. */
function envOf(bound: boolean) {
  const created: Array<{ id: string; params: unknown }> = [];
  const env = {
    ENVIRONMENT: "test",
    DEPLOY_ENCRYPTION_KEY: TEST_KEK,
    ...(bound ? { SSH_SESSION: {} as NonNullable<Env["SSH_SESSION"]>, DEPLOYMENT_WORKFLOW: { create: async (o: (typeof created)[number]) => void created.push(o) } as unknown as NonNullable<Env["DEPLOYMENT_WORKFLOW"]> } : {}),
  } as Env;
  return { env, created };
}

/** The fixture's server, validated, and the queue's sequence after the fixture's rows. */
async function validatedServer(db: TransactionalSqlExecutor) {
  await rows(db, "UPDATE deploy.server_settings SET is_reachable = true, is_usable = true, force_disabled = false WHERE server_id = 1");
  await db.execute("RESET ROLE");
  await db.execute("SELECT setval(pg_get_serial_sequence('deploy.application_deployment_queues', 'id'), GREATEST((SELECT max(id) FROM deploy.application_deployment_queues), 1))");
}

async function run(db: TransactionalSqlExecutor, env: Env, tool: string, args: Record<string, unknown>): Promise<NativeToolResult> {
  const req = new Request(`https://deploy-core.internal/v1/internal/mcp/${ORG_PUBLIC}/tools/${tool}`, { method: "POST", body: JSON.stringify({ args, can_read_sensitive: false, abilities: ["read", "deploy"] }) });
  const res = await handleMcpTool(req, env, ORG, ORG_PUBLIC, tool, ((_e: Env, orgId: string, fn: (tx: SqlExecutor) => Promise<unknown>) => withOrg(db, orgId, fn)) as never);
  expect(res.status).toBe(200);
  return (await res.json()) as NativeToolResult;
}

/** The application's deployments, but the fixture's own (a failed one). */
const deployments = async (db: TransactionalSqlExecutor, app: string) =>
  (await rows(db, "SELECT q.deployment_uuid, q.pull_request_id, q.force_rebuild, q.is_api, q.is_mcp, q.status FROM deploy.application_deployment_queues q JOIN deploy.applications a ON q.application_id = a.id::text WHERE a.uuid = $1 ORDER BY q.id", [app])).filter(
    (d) => !String(d.deployment_uuid).startsWith("q5parity"),
  );
const appId = async (db: TransactionalSqlExecutor) => String((await rows(db, "SELECT id FROM deploy.applications WHERE uuid = $1", [GIT]))[0]!.id);

describe("deploy by uuid (Deploy::handle(), McpDeployQueueTest)", () => {
  it("queues an MCP deployment and hands it to its Workflow after the commit", async () => {
    await fixture.inCase(async (db) => {
      await validatedServer(db);
      const { env, created } = envOf(true);
      const r = await run(db, env, "deploy", { uuid: GIT, force: "true" });
      if (!r.ok) throw new Error(r.error);
      const [row] = await deployments(db, GIT);
      expect(row).toMatchObject({ pull_request_id: 0, force_rebuild: true, is_api: false, is_mcp: true, status: "in_progress" });
      const uuid = String(row!.deployment_uuid);
      expect(r.data).toEqual({
        ok: true,
        message: "Deployment request queued.",
        application_uuid: GIT,
        deployment_uuid: uuid,
        force: true,
        pull_request_id: 0,
        next_tools: [{ tool: "get_deployment", args: { uuid, include_log_summary: true }, hint: "Poll status / failure summary" }],
      });
      expect(r.context).toEqual({ resource_uuid: GIT, deployment_uuid: uuid });
      expect(r.audit).toEqual({ event: "mcp.deploy", context: { application_uuid: GIT, deployment_uuid: uuid, force_rebuild: true, pull_request_id: 0 } });
      expect(created.map((c) => c.id)).toEqual([uuid]);
    });
  });

  it("queues behind a deployment of the same application that is in progress", async () => {
    await fixture.inCase(async (db) => {
      await validatedServer(db);
      await rows(db, "INSERT INTO deploy.application_deployment_queues (org_id, application_id, deployment_uuid, status, server_id, \"commit\") VALUES ($1, $2, 'running-deployment', 'in_progress', 1, 'abc1234')", [ORG, await appId(db)]);
      const { env, created } = envOf(true);
      const r = await run(db, env, "deploy", { uuid: GIT });
      expect(r.ok).toBe(true);
      expect((await deployments(db, GIT)).map((d) => [d.deployment_uuid === "running-deployment", d.status])).toEqual([
        [true, "in_progress"],
        [false, "queued"],
      ]);
      expect(created).toEqual([]);
    });
  });

  it("skips a deployment of a commit that is already in progress", async () => {
    await fixture.inCase(async (db) => {
      await validatedServer(db);
      await rows(db, "INSERT INTO deploy.application_deployment_queues (org_id, application_id, deployment_uuid, status, server_id, \"commit\") VALUES ($1, $2, 'running-deployment', 'in_progress', 1, 'HEAD')", [ORG, await appId(db)]);
      const r = await run(db, envOf(true).env, "deploy", { uuid: GIT });
      expect(r).toEqual({ ok: true, data: { ok: false, message: "Deployment already queued for this commit.", deployment_uuid: "running-deployment" }, context: { resource_uuid: GIT } });
      expect(await deployments(db, GIT)).toHaveLength(1);
    });
  });

  it.each([3000000000, -1])("rejects a pull request id outside the database integer range (%s)", async (pullRequestId) => {
    await fixture.inCase(async (db) => {
      await validatedServer(db);
      const r = await run(db, envOf(true).env, "deploy", { uuid: GIT, pull_request_id: pullRequestId });
      expect(r).toEqual({ ok: false, error: "pull_request_id must be between 0 and 2147483647.", context: { resource_uuid: GIT } });
      expect(await deployments(db, GIT)).toEqual([]);
    });
  });

  it("answers an application it does not find, and what Freeploy's engine cannot do, before anything is queued", async () => {
    await fixture.inCase(async (db) => {
      await validatedServer(db);
      expect(await run(db, envOf(true).env, "deploy", { uuid: "nope" })).toEqual({ ok: false, error: "Application [nope] not found.", context: { resource_uuid: "nope" } });
      expect(await run(db, envOf(false).env, "deploy", { uuid: GIT })).toEqual({ ok: false, error: APPLICATION_SERVICE_MESSAGES.deployUnavailable, context: { resource_uuid: GIT } });
      expect(await run(db, envOf(true).env, "deploy", { uuid: GIT, cancel_previous: "queued" })).toEqual({ ok: false, error: LIFECYCLE_MESSAGES.cancelPreviousUnavailable, context: { resource_uuid: GIT } });
      expect(await deployments(db, GIT)).toEqual([]);
    });
  });
});

describe("cancel_deployment (CancelDeployment::handle())", () => {
  it("cancels a queued deployment, logs it as an MCP cancel, and refuses one that is no longer cancellable", async () => {
    await fixture.inCase(async (db) => {
      await validatedServer(db);
      await rows(db, "INSERT INTO deploy.application_deployment_queues (org_id, application_id, deployment_uuid, status, server_id, \"commit\") VALUES ($1, $2, 'dep-queued', 'queued', 1, 'HEAD')", [ORG, await appId(db)]);
      const { env } = envOf(true);
      const r = await run(db, env, "cancel_deployment", { uuid: "dep-queued" });
      if (!r.ok) throw new Error(r.error);
      expect(r.data).toEqual({ ok: true, message: "Deployment cancelled successfully.", deployment_uuid: "dep-queued", status: "cancelled-by-user" });
      expect(r.audit?.event).toBe("mcp.deployment.cancelled");
      const [row] = await rows(db, "SELECT status, finished_at IS NOT NULL AS finished, logs FROM deploy.application_deployment_queues WHERE deployment_uuid = 'dep-queued'");
      expect(row).toMatchObject({ status: "cancelled-by-user", finished: true });
      expect(String(row!.logs)).toContain(LIFECYCLE_MESSAGES.cancelledViaMcp);

      expect(await run(db, env, "cancel_deployment", { uuid: "dep-queued" })).toEqual({ ok: false, error: "Deployment cannot be cancelled. Current status: cancelled-by-user", context: { resource_uuid: "dep-queued" } });
      expect(await run(db, env, "cancel_deployment", { uuid: "nope" })).toEqual({ ok: false, error: "Deployment [nope] not found.", context: { resource_uuid: "nope" } });
      expect(await run(db, env, "cancel_deployment", {})).toEqual({ ok: false, error: "uuid argument is required." });
    });
  });
});
