// Derived from coollabsio/coolify@91b7e3e:app/Mcp/Tools/{Deploy,CancelDeployment,Control}.php and
// bootstrap/helpers/applications.php (queue_application_deployment) (Apache-2.0), modified.
//
// freeploy-mcp-server MC3 (mc3-lifecycle): what Deploy (by uuid), CancelDeployment and Control (an application, a
// database, a service) do once api-edge has checked the deploy ability and the arguments it can check alone. Control's
// jobs (StopApplication, StartDatabase, StopService, …) are queued as /api/v1 queues them (DP-134, DP-140, DP-196) and
// handed to the deployment Workflow after the commit. A deployment is queued as the API queues one (DP-131), marked
// is_mcp, and handed to its Workflow once the tool's transaction has committed. What Freeploy's engine cannot do yet
// is answered as the tool's error, as /api/v1 answers it with a 501: deploying without the SSH executor and the
// deployment Workflow, and cancelling previous deployments (cancel_previous).
import type { SqlExecutor } from "@saas/db/hyperdrive";
import { acquireDatabaseOperation, releaseDatabaseOperation, type ApiRow, type DeployDeploymentRow } from "@saas/db/deploy";
import { CANCEL_PREVIOUS, type NativeToolResult } from "@saas/contracts/coolify-mcp";
import { rowsOf } from "../../api-v1/context.js";
import { rowValue } from "../../api-v1/models.js";
import { canDeployApplications } from "../../api-v1/application-deploy.js";
import { APPLICATION_SERVICE_MESSAGES } from "../../applications/service.js";
import { DATABASE_SERVICE_MESSAGES } from "../../databases/service.js";
import { SERVICE_CONFIGURATION_MESSAGES } from "../../services/configuration.js";
import { RESERVATION_MESSAGES, RESERVATION_TTL_SECONDS } from "../../databases/operation-reservation.js";
import { findApiDatabase } from "../../api-v1/databases.js";
import { serviceStatusOf } from "../../api-v1/services.js";
import { canRunApplicationJobs, dispatchApplicationJob } from "../../deployments/application-jobs.js";
import { canRunResourceJobs, dispatchResourceJob, type ResourceJobParams } from "../../deployments/resource-jobs.js";
import { needsExecutor } from "../../applications/resources.js";
import { DeploymentError, cancelDeployment, queueDeployment } from "../../deployments/service.js";
import { deploymentServiceContext, dispatchDeploymentWorkflow, startDeployment, type DeploymentDeps } from "../../handlers/deployments.js";
import type { NativeTool, NativeToolContext } from "../native.js";

export const LIFECYCLE_MESSAGES = {
  /** Freeploy's: CancelPreviousDeployments needs the deployment's containers on the server. */
  cancelPreviousUnavailable: needsExecutor("Cancelling previous deployments"),
  /** CancelDeployment's log line. */
  cancelledViaMcp: "Deployment cancelled by user via MCP.",
} as const;

const MAX_PULL_REQUEST = 2147483647;
const CANCELLABLE = ["queued", "in_progress"];

const fail = (error: string, context?: Record<string, unknown>): NativeToolResult => ({ ok: false, error, ...(context ? { context } : {}) });

/** FILTER_VALIDATE_BOOLEAN */
const filterBool = (v: unknown): boolean => v === true || v === 1 || (typeof v === "string" && ["1", "true", "on", "yes"].includes(v.trim().toLowerCase()));

/** (int) of a request value. */
const intCast = (v: unknown): number => (typeof v === "number" ? Math.trunc(v) : typeof v === "boolean" ? Number(v) : Number(/^\s*[+-]?\d+/.exec(String(v ?? ""))?.[0] ?? 0));

/** The deployment queue over the tool's later transactions. */
function deploymentDeps(c: NativeToolContext): DeploymentDeps {
  return {
    run: (env, orgId, fn) => c.sql((tx) => fn(deploymentServiceContext(tx, orgId, env))),
    dispatch: dispatchDeploymentWorkflow,
  };
}

/** Application::ownedByCurrentTeamAPI($teamId)->where('uuid', $uuid)->first() */
async function applicationRow(tx: SqlExecutor, uuid: string): Promise<ApiRow | null> {
  return (await rowsOf(tx)("applications", "t.deleted_at IS NULL AND t.uuid = $1", [uuid]))[0] ?? null;
}

/** Deploy::handle() from the uuid on: api-edge has checked the ability, uuid xor tag, and cancel_previous. */
const deploy: NativeTool = async (tx, c, args) => {
  const uuid = args.uuid;
  if (typeof uuid !== "string") return fail("uuid argument is required.");
  const cancelPrevious = String(args.cancel_previous ?? "none").trim().toLowerCase();
  if (!(CANCEL_PREVIOUS as readonly string[]).includes(cancelPrevious)) return fail("cancel_previous must be one of: none, queued, building.");

  if (!(await applicationRow(tx, uuid))) return fail(`Application [${uuid}] not found.`, { resource_uuid: uuid });

  const force = filterBool(args.force);
  const pullRequestId = intCast(args.pull_request_id ?? 0);
  if (pullRequestId < 0 || pullRequestId > MAX_PULL_REQUEST) return fail("pull_request_id must be between 0 and 2147483647.", { resource_uuid: uuid });

  // Freeploy's: what the engine cannot do is refused before anything is queued.
  if (!canDeployApplications(c.env)) return fail(APPLICATION_SERVICE_MESSAGES.deployUnavailable, { resource_uuid: uuid });
  if (cancelPrevious !== "none") return fail(LIFECYCLE_MESSAGES.cancelPreviousUnavailable, { resource_uuid: uuid });

  let outcome;
  try {
    outcome = await queueDeployment(deploymentServiceContext(tx, c.orgId, c.env), uuid, { forceRebuild: force, pullRequestId, isMcp: true });
  } catch (e) {
    if (!(e instanceof DeploymentError)) throw e;
    // queue_application_deployment()'s queue_full: not queued, answered as data.
    if (e.status === 409) return { ok: true, data: { ok: false, message: e.message, deployment_uuid: null }, context: { resource_uuid: uuid } };
    return fail(e.message, { resource_uuid: uuid });
  }
  if (!outcome) return fail(`Application [${uuid}] not found.`, { resource_uuid: uuid });
  if (outcome.status === "skipped") return { ok: true, data: { ok: false, message: outcome.message, deployment_uuid: outcome.deploymentUuid }, context: { resource_uuid: uuid } };

  const deploymentUuid = outcome.deploymentUuid;
  const started = outcome.dispatch;
  if (started) {
    // ApplicationDeploymentJob::dispatch(): a job that cannot start fails its deployment, and the call fails with it.
    c.afterCommit(async () => {
      const reason = await startDeployment(c.env, c.orgId, started, deploymentDeps(c));
      return reason === null ? undefined : fail(`Deployment could not be started: ${reason}`, { resource_uuid: uuid, deployment_uuid: deploymentUuid });
    });
  }
  return {
    ok: true,
    data: {
      ok: true,
      message: "Deployment request queued.",
      application_uuid: uuid,
      deployment_uuid: deploymentUuid,
      force,
      pull_request_id: pullRequestId,
      next_tools: [{ tool: "get_deployment", args: { uuid: deploymentUuid, include_log_summary: true }, hint: "Poll status / failure summary" }],
    },
    context: { resource_uuid: uuid, deployment_uuid: deploymentUuid },
    audit: { event: "mcp.deploy", context: { application_uuid: uuid, deployment_uuid: deploymentUuid, force_rebuild: force, pull_request_id: pullRequestId } },
  };
};

/** CancelDeployment::handle() once the deploy ability is checked. */
const cancel: NativeTool = async (tx, c, args) => {
  const uuid = args.uuid;
  if (typeof uuid !== "string" || uuid === "") return fail("uuid argument is required.");
  const rows = rowsOf(tx);
  // The org's deployments (row-level security): another team's is not found.
  const deployment = (await rows("application_deployment_queues", "t.deployment_uuid = $1", [uuid]))[0];
  if (!deployment) return fail(`Deployment [${uuid}] not found.`, { resource_uuid: uuid });
  // ->application()->withTrashed(): authorized by the application's team, and still cancellable after its delete.
  const application = (await rows("applications", "t.id = $1", [intCast(rowValue(deployment, "application_id"))]))[0];
  if (!application) return fail(`Deployment [${uuid}] not found.`, { resource_uuid: uuid });

  const id = rowValue(deployment, "id");
  const updated = await tx.execute(
    `UPDATE deploy.application_deployment_queues SET status = 'cancelled-by-user', finished_at = now(), updated_at = now() WHERE id = $1 AND status = ANY($2::text[]) RETURNING id`,
    [id, CANCELLABLE],
  );
  if (updated.rows.length !== 1) {
    const current = await tx.execute<{ status: string }>("SELECT status FROM deploy.application_deployment_queues WHERE id = $1", [id]);
    return fail(`Deployment cannot be cancelled. Current status: ${current.rows[0]?.status ?? ""}`, { resource_uuid: uuid });
  }

  // addLogEntry(), CleanupCancelledDeployment::run() and next_after_cancel(): each failure is swallowed, as Coolify's.
  if (rowValue(application, "deleted_at") === null) {
    try {
      const outcome = await cancelDeployment(deploymentServiceContext(tx, c.orgId, c.env), String(rowValue(application, "uuid")), uuid, LIFECYCLE_MESSAGES.cancelledViaMcp);
      const next: DeployDeploymentRow[] = outcome?.dispatch ?? [];
      if (next.length) {
        c.afterCommit(async () => {
          for (const d of next) await startDeployment(c.env, c.orgId, d, deploymentDeps(c));
        });
      }
    } catch (e) {
      console.warn(JSON.stringify({ msg: "mcp cancel_deployment cleanup failed", deployment_uuid: uuid, error: e instanceof Error ? e.message : String(e) }));
    }
  }

  return {
    ok: true,
    data: { ok: true, message: "Deployment cancelled successfully.", deployment_uuid: uuid, status: "cancelled-by-user" },
    context: { resource_uuid: uuid },
    audit: {
      event: "mcp.deployment.cancelled",
      context: { deployment_uuid: uuid, application_id: String(rowValue(deployment, "application_id")), server_id: rowValue(deployment, "server_id") },
    },
  };
};

type Kind = "application" | "database" | "service";
type Action = "start" | "stop" | "restart";
const KINDS: readonly string[] = ["application", "database", "service"];
const ACTIONS: readonly string[] = ["start", "stop", "restart"];
const ucfirst = (s: string): string => s.charAt(0).toUpperCase() + s.slice(1);

/**
 * Control::handle() for an application, a database or a service, once api-edge has checked the ability, the resource,
 * the action, the uuid and a stop's confirm (a service's application or database runs the REST route at the edge).
 */
const control: NativeTool = async (tx, c, args) => {
  const kind = args.resource;
  const action = args.action;
  const uuid = args.uuid;
  if (typeof kind !== "string" || !KINDS.includes(kind)) return fail("resource must be application, database, service, service_application, or service_database.");
  if (typeof action !== "string" || !ACTIONS.includes(action)) return fail("action must be start, stop, or restart.");
  if (typeof uuid !== "string" || uuid === "") return fail("uuid argument is required.");
  const context = { resource_uuid: uuid, action };

  const result =
    kind === "application" ? await controlApplication(tx, c, uuid, action as Action) : kind === "database" ? await controlDatabase(tx, c, uuid, action as Action) : await controlService(tx, c, uuid, action as Action);
  if (result === null) return fail(`${ucfirst(kind)} [${uuid}] not found.`, { resource_uuid: uuid });
  if ("error" in result) return fail(result.error, { resource_uuid: uuid });
  return {
    ok: true,
    data: { ok: true, resource: kind, uuid, action, ...result.data },
    context,
    audit: { event: "mcp.control", context: { resource: kind as Kind, action, resource_uuid: uuid } },
  };
};

type Controlled = { data: Record<string, unknown> } | { error: string } | null;

/** Control::controlApplication(): StopApplication::dispatch($application, false, true), or a (restart) deployment. */
async function controlApplication(tx: SqlExecutor, c: NativeToolContext, uuid: string, action: Action): Promise<Controlled> {
  const row = await applicationRow(tx, uuid);
  if (!row) return null;
  if (action === "stop") {
    if (!canRunApplicationJobs(c.env)) return { error: APPLICATION_SERVICE_MESSAGES.stopUnavailable };
    const applicationId = String(rowValue(row, "id"));
    c.afterCommit(async () => {
      try {
        await dispatchApplicationJob(c.env, uuid, { orgId: c.orgId, job: "stop", applicationId, dockerCleanup: true });
      } catch (e) {
        return fail(e instanceof Error ? e.message : String(e), { resource_uuid: uuid });
      }
      return undefined;
    });
    return { data: { message: "Application stopping request queued." } };
  }
  if (!canDeployApplications(c.env)) return { error: action === "restart" ? APPLICATION_SERVICE_MESSAGES.restartUnavailable : APPLICATION_SERVICE_MESSAGES.deployUnavailable };
  let outcome;
  try {
    outcome = await queueDeployment(deploymentServiceContext(tx, c.orgId, c.env), uuid, { forceRebuild: false, restartOnly: action === "restart", isMcp: true });
  } catch (e) {
    if (!(e instanceof DeploymentError)) throw e;
    if (e.status === 409) return { data: { message: e.message, deployment_uuid: null } };
    return { error: e.message };
  }
  if (!outcome) return null;
  if (outcome.status === "skipped") return { data: { message: outcome.message, deployment_uuid: outcome.deploymentUuid } };
  const started = outcome.dispatch;
  if (started) {
    c.afterCommit(async () => {
      const reason = await startDeployment(c.env, c.orgId, started, deploymentDeps(c));
      return reason === null ? undefined : fail(`Deployment could not be started: ${reason}`, { resource_uuid: uuid, deployment_uuid: outcome.deploymentUuid });
    });
  }
  return {
    data: {
      message: action === "restart" ? "Restart request queued." : "Deployment request queued.",
      deployment_uuid: outcome.deploymentUuid,
      next_tools: [{ tool: "get_deployment", args: { uuid: outcome.deploymentUuid }, hint: "Poll deployment status" }],
    },
  };
}

/** A job handed to the deployment Workflow after the commit; a database's reservation is given back when it cannot be. */
function queueJob(c: NativeToolContext, job: ResourceJobParams, uuid: string): void {
  c.afterCommit(async () => {
    try {
      await dispatchResourceJob(c.env, job);
    } catch (e) {
      if (job.resource === "database" && job.reservation) await c.sql((tx) => releaseDatabaseOperation(tx, job.uuid, job.reservation!)).catch(() => undefined);
      return fail(e instanceof Error ? e.message : String(e), { resource_uuid: uuid });
    }
    return undefined;
  });
}

/** Control::controlDatabase(): StopDatabase, or StartDatabase / RestartDatabase under the database's reservation. */
async function controlDatabase(tx: SqlExecutor, c: NativeToolContext, uuid: string, action: Action): Promise<Controlled> {
  const found = await findApiDatabase(tx, uuid);
  if (!found) return null;
  const unavailable = { start: DATABASE_SERVICE_MESSAGES.startUnavailable, restart: DATABASE_SERVICE_MESSAGES.restartUnavailable, stop: DATABASE_SERVICE_MESSAGES.stopUnavailable }[action];
  if (action === "stop") {
    if (!canRunResourceJobs(c.env)) return { error: unavailable };
    queueJob(c, { orgId: c.orgId, resource: "database", job: "stop", uuid: found.db.uuid, dockerCleanup: true }, uuid);
    return { data: { message: "Database stopping request queued." } };
  }
  if (action === "start" && (found.db.status ?? "").includes("running")) return { data: { message: "Database is already running." } };
  if (!canRunResourceJobs(c.env)) return { error: unavailable };
  // StartDatabase::reserveOperation(): another start, restart or import holds the database.
  const reservation = crypto.randomUUID();
  if (!(await acquireDatabaseOperation(tx, c.orgId, found.db.uuid, reservation, RESERVATION_TTL_SECONDS))) return { error: RESERVATION_MESSAGES.inProgress };
  queueJob(c, { orgId: c.orgId, resource: "database", job: action, uuid: found.db.uuid, dockerCleanup: true, reservation }, uuid);
  return { data: { message: action === "restart" ? "Database restart request queued." : "Database starting request queued." } };
}

/** Control::controlService(): StopService, RestartService::dispatch($service, false), StartService. */
async function controlService(tx: SqlExecutor, c: NativeToolContext, uuid: string, action: Action): Promise<Controlled> {
  const rows = rowsOf(tx);
  const row = (await rows("services", "t.deleted_at IS NULL AND t.uuid = $1", [uuid]))[0];
  if (!row) return null;
  const unavailable = { start: SERVICE_CONFIGURATION_MESSAGES.start, restart: SERVICE_CONFIGURATION_MESSAGES.restart, stop: SERVICE_CONFIGURATION_MESSAGES.stop }[action];
  if (action === "start" && (await serviceStatusOf(rows, rowValue(row, "id"))).includes("running")) return { data: { message: "Service is already running." } };
  if (!canRunResourceJobs(c.env)) return { error: unavailable };
  queueJob(c, { orgId: c.orgId, resource: "service", job: action, uuid, pullLatestImages: false, dockerCleanup: true }, uuid);
  return { data: { message: { stop: "Service stopping request queued.", restart: "Service restart request queued.", start: "Service starting request queued." }[action] } };
}

export const LIFECYCLE_TOOLS: Record<string, NativeTool> = { deploy, cancel_deployment: cancel, control };
