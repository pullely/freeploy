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

describe("control (Control::handle(), McpDeployQueueTest)", () => {
  const PG = "b1paritypostgres00000001";
  const SERVICE = "f1parityservice000000001";
  const OTHER_SERVICE = "f2otherservice0000000002";
  const paramsOf = (created: Array<{ id: string; params: unknown }>) => created.map((c) => c.params as Record<string, unknown>);

  it("starts an application as an MCP deployment, restarts it as a restart-only one, and stops it with StopApplication", async () => {
    await fixture.inCase(async (db) => {
      await validatedServer(db);
      const { env, created } = envOf(true);
      const start = await run(db, env, "control", { resource: "application", action: "start", uuid: GIT });
      if (!start.ok) throw new Error(start.error);
      const [row] = await deployments(db, GIT);
      expect(row).toMatchObject({ is_mcp: true, force_rebuild: false, status: "in_progress" });
      expect(start.data).toEqual({
        ok: true,
        resource: "application",
        uuid: GIT,
        action: "start",
        message: "Deployment request queued.",
        deployment_uuid: row!.deployment_uuid,
        next_tools: [{ tool: "get_deployment", args: { uuid: row!.deployment_uuid }, hint: "Poll deployment status" }],
      });
      expect(start.context).toEqual({ resource_uuid: GIT, action: "start" });
      expect(start.audit).toEqual({ event: "mcp.control", context: { resource: "application", action: "start", resource_uuid: GIT } });

      // The same commit in progress would be skipped (queue_application_deployment()), as Coolify skips it.
      expect(await run(db, env, "control", { resource: "application", action: "restart", uuid: GIT })).toMatchObject({ ok: true, data: { message: "Deployment already queued for this commit.", deployment_uuid: row!.deployment_uuid } });
      await rows(db, "UPDATE deploy.application_deployment_queues SET status = 'finished' WHERE deployment_uuid = $1", [row!.deployment_uuid]);
      const restart = await run(db, env, "control", { resource: "application", action: "restart", uuid: GIT });
      if (!restart.ok) throw new Error(restart.error);
      expect((restart.data as Record<string, unknown>).message).toBe("Restart request queued.");
      expect((await rows(db, "SELECT restart_only, status FROM deploy.application_deployment_queues WHERE deployment_uuid = $1", [(restart.data as Record<string, unknown>).deployment_uuid]))[0]).toEqual({ restart_only: true, status: "in_progress" });

      const stop = await run(db, env, "control", { resource: "application", action: "stop", uuid: GIT, confirm: true });
      if (!stop.ok) throw new Error(stop.error);
      expect((stop.data as Record<string, unknown>).message).toBe("Application stopping request queued.");
      expect(paramsOf(created).slice(-1)[0]).toMatchObject({ orgId: ORG, job: "stop", applicationId: await appId(db), dockerCleanup: true });
    });
  });

  it("queues behind a deployment of the same application that is in progress", async () => {
    await fixture.inCase(async (db) => {
      await validatedServer(db);
      await rows(db, "INSERT INTO deploy.application_deployment_queues (org_id, application_id, deployment_uuid, status, server_id, \"commit\") VALUES ($1, $2, 'running-deployment', 'in_progress', 1, 'abc1234')", [ORG, await appId(db)]);
      const r = await run(db, envOf(true).env, "control", { resource: "application", action: "start", uuid: GIT });
      expect(r.ok).toBe(true);
      expect((await deployments(db, GIT)).map((d) => d.status)).toEqual(["in_progress", "queued"]);
    });
  });

  it("starts, restarts and stops a database through the deployment Workflow, under its operation reservation", async () => {
    await fixture.inCase(async (db) => {
      await validatedServer(db);
      const { env, created } = envOf(true);
      const start = await run(db, env, "control", { resource: "database", action: "start", uuid: PG });
      expect(start.ok && (start.data as Record<string, unknown>).message).toBe("Database starting request queued.");
      expect(paramsOf(created)[0]).toMatchObject({ orgId: ORG, resource: "database", job: "start", uuid: PG, dockerCleanup: true, reservation: expect.any(String) });
      // The start holds the reservation: a restart now is refused.
      expect(await run(db, env, "control", { resource: "database", action: "restart", uuid: PG })).toEqual({ ok: false, error: "Another start, restart or import of this database is already in progress.", context: { resource_uuid: PG } });
      const stop = await run(db, env, "control", { resource: "database", action: "stop", uuid: PG, confirm: true });
      expect(stop.ok && (stop.data as Record<string, unknown>).message).toBe("Database stopping request queued.");
      expect(paramsOf(created).map((p) => p.job)).toEqual(["start", "stop"]);
    });
  });

  it("answers a running database's and service's start without queueing anything", async () => {
    await fixture.inCase(async (db) => {
      await validatedServer(db);
      await rows(db, "UPDATE deploy.standalone_postgresqls SET status = 'running:healthy' WHERE uuid = $1", [PG]);
      for (const table of ["service_applications", "service_databases"]) await rows(db, `UPDATE deploy.${table} SET status = 'running:healthy' WHERE service_id = (SELECT id FROM deploy.services WHERE uuid = $1)`, [SERVICE]);
      const { env, created } = envOf(true);
      expect(await run(db, env, "control", { resource: "database", action: "start", uuid: PG })).toMatchObject({ ok: true, data: { message: "Database is already running." } });
      expect(await run(db, env, "control", { resource: "service", action: "start", uuid: SERVICE })).toMatchObject({ ok: true, data: { message: "Service is already running." } });
      expect(created).toEqual([]);
    });
  });

  it("starts, restarts and stops a service, and does not find another org's", async () => {
    await fixture.inCase(async (db) => {
      await validatedServer(db);
      const { env, created } = envOf(true);
      const messages: unknown[] = [];
      for (const action of ["start", "restart", "stop"]) {
        const r = await run(db, env, "control", { resource: "service", action, uuid: SERVICE, confirm: true });
        messages.push(r.ok ? (r.data as Record<string, unknown>).message : r.error);
      }
      expect(messages).toEqual(["Service starting request queued.", "Service restart request queued.", "Service stopping request queued."]);
      expect(paramsOf(created).map((p) => [p.resource, p.job, p.uuid, p.pullLatestImages, p.dockerCleanup])).toEqual([
        ["service", "start", SERVICE, false, true],
        ["service", "restart", SERVICE, false, true],
        ["service", "stop", SERVICE, false, true],
      ]);
      expect(await run(db, env, "control", { resource: "service", action: "restart", uuid: OTHER_SERVICE })).toEqual({ ok: false, error: `Service [${OTHER_SERVICE}] not found.`, context: { resource_uuid: OTHER_SERVICE } });
      expect(await run(db, env, "control", { resource: "database", action: "restart", uuid: "nope" })).toEqual({ ok: false, error: "Database [nope] not found.", context: { resource_uuid: "nope" } });
    });
  });

  it("answers what Freeploy's engine cannot do without the SSH executor and the Workflow, before anything is queued", async () => {
    await fixture.inCase(async (db) => {
      await validatedServer(db);
      const { env } = envOf(false);
      expect(await run(db, env, "control", { resource: "application", action: "stop", uuid: GIT, confirm: true })).toEqual({ ok: false, error: APPLICATION_SERVICE_MESSAGES.stopUnavailable, context: { resource_uuid: GIT } });
      expect(await run(db, env, "control", { resource: "application", action: "restart", uuid: GIT })).toEqual({ ok: false, error: APPLICATION_SERVICE_MESSAGES.restartUnavailable, context: { resource_uuid: GIT } });
      const db1 = await run(db, env, "control", { resource: "database", action: "start", uuid: PG });
      expect(db1.ok).toBe(false);
      expect(await deployments(db, GIT)).toEqual([]);
    });
  });
});
