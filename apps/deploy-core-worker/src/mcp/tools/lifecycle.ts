// Derived from coollabsio/coolify@91b7e3e:app/Mcp/Tools/{Deploy,CancelDeployment}.php and
// bootstrap/helpers/applications.php (queue_application_deployment) (Apache-2.0), modified.
//
// freeploy-mcp-server MC3 (mc3-lifecycle): what Deploy (by uuid) and CancelDeployment do once api-edge has checked the
// deploy ability and the arguments it can check alone. A deployment is queued as the API queues one (DP-131), marked
// is_mcp, and handed to its Workflow once the tool's transaction has committed. What Freeploy's engine cannot do yet
// is answered as the tool's error, as /api/v1 answers it with a 501: deploying without the SSH executor and the
// deployment Workflow, and cancelling previous deployments (cancel_previous).
import type { SqlExecutor } from "@saas/db/hyperdrive";
import type { ApiRow, DeployDeploymentRow } from "@saas/db/deploy";
import { CANCEL_PREVIOUS, type NativeToolResult } from "@saas/contracts/coolify-mcp";
import { rowsOf } from "../../api-v1/context.js";
import { rowValue } from "../../api-v1/models.js";
import { canDeployApplications } from "../../api-v1/application-deploy.js";
import { APPLICATION_SERVICE_MESSAGES } from "../../applications/service.js";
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

export const LIFECYCLE_TOOLS: Record<string, NativeTool> = { deploy, cancel_deployment: cancel };
