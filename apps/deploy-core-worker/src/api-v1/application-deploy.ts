// Derived from coollabsio/coolify@91b7e3e:app/Http/Controllers/Api/ApplicationsController.php (action_deploy,
// action_restart, the instant deploy of create_application), app/Http/Controllers/Api/DeployController.php
// (deploy_resource for an application) and bootstrap/helpers/applications.php (queue_application_deployment's
// dispatch) (Apache-2.0), modified.
//
// The API's deploys of an application (DP-131): where the SSH executor and the deployment Workflow are bound (stage),
// a deployment is queued as Coolify queues one from the API (is_api; an instant deploy with no_questions_asked),
// in the request's transaction, and the deployments it started are handed to their Workflow once that transaction
// has committed. Without the bindings (prod) every caller keeps its 501.
import type { SqlExecutor } from "@saas/db/hyperdrive";
import type { DeployDeploymentRow } from "@saas/db/deploy";
import { coolifyJson, obj, type CoolifyAnswer } from "@saas/contracts/coolify-api";
import type { Env } from "../env.js";
import { deploymentServiceContext, dispatchDeploymentWorkflow, startDeployment, type DeploymentDeps } from "../handlers/deployments.js";
import { DeploymentError, queueDeployment, type QueueOutcome } from "../deployments/service.js";
import { message, unavailable, type ApiV1Context } from "./context.js";

/** Freeploy's: an application is deployed from the API only where SSH_SESSION and DEPLOYMENT_WORKFLOW are bound. */
export const canDeployApplications = (env: Env): boolean => Boolean(env.SSH_SESSION && env.DEPLOYMENT_WORKFLOW);

/** What a request queued: its answer, and the deployments to hand to their Workflow after the commit. */
export interface Queued {
  answer: CoolifyAnswer;
  started: DeployDeploymentRow[];
}

/** The answer of queue_application_deployment() when it did not queue: a full queue (deploy_resource's 429), a refusal. */
export function refusedAnswer(e: DeploymentError): CoolifyAnswer {
  if (e.status === 409) return coolifyJson(obj({ message: e.message }), 429, { "retry-after": "60" });
  if (e.status === 501) return unavailable(e.message);
  return message(e.message, e.status);
}

/**
 * queue_application_deployment() from the API, in the request's transaction. Throws DeploymentError for what
 * Coolify refuses (refusedAnswer()). Null when the application is not the org's.
 */
export async function queueFromApi(
  tx: SqlExecutor,
  c: Pick<ApiV1Context, "orgId" | "env">,
  applicationUuid: string,
  options: { forceRebuild?: boolean; restartOnly?: boolean; noQuestionsAsked?: boolean },
): Promise<QueueOutcome | null> {
  return queueDeployment(deploymentServiceContext(tx, c.orgId, c.env), applicationUuid, { ...options, isApi: true });
}

/** The deployment queue over the API's transactions. */
function apiDeploymentDeps(c: ApiV1Context): DeploymentDeps {
  return {
    run: (env, orgId, fn) => c.sql(env, orgId, (tx) => fn(deploymentServiceContext(tx, orgId, env))),
    dispatch: dispatchDeploymentWorkflow,
  };
}

/**
 * ApplicationDeploymentJob::dispatch() for each deployment the request started, after its commit. A job that
 * cannot be started fails its deployment (fail_undispatchable_deployment) and the request answers the error, as
 * Coolify rethrows it.
 */
export async function startQueued(c: ApiV1Context, queued: Queued): Promise<CoolifyAnswer> {
  for (const deployment of queued.started) {
    const reason = await startDeployment(c.env, c.orgId, deployment, apiDeploymentDeps(c));
    if (reason !== null) return message(`Deployment could not be started: ${reason}`, 500);
  }
  return queued.answer;
}

/** action_deploy and action_restart, once the application is found and the deploy ability allowed. */
export async function actionQueue(tx: SqlExecutor, c: ApiV1Context, uuid: string, which: "start" | "restart"): Promise<Queued> {
  const input = await actionInput(c);
  try {
    const outcome = await queueFromApi(tx, c, uuid, which === "restart" ? { restartOnly: true } : { forceRebuild: input.force, noQuestionsAsked: input.instantDeploy });
    if (!outcome) return { answer: message("Application not found.", 404), started: [] };
    if (outcome.status === "skipped") return { answer: message(outcome.message, 200), started: [] };
    const text = which === "restart" ? "Restart request queued." : "Deployment request queued.";
    return { answer: coolifyJson(obj({ message: text, deployment_uuid: outcome.deploymentUuid })), started: outcome.dispatch ? [outcome.dispatch] : [] };
  } catch (e) {
    if (e instanceof DeploymentError) return { answer: refusedAnswer(e), started: [] };
    throw e;
  }
}

/** $request->boolean('force') and $request->boolean('instant_deploy'): the query string or the body. */
async function actionInput(c: ApiV1Context): Promise<{ force: boolean; instantDeploy: boolean }> {
  const all: Record<string, unknown> = {};
  c.url.searchParams.forEach((v, k) => (all[k] = v));
  try {
    const text = await c.request.clone().text();
    const body: unknown = text.trim() === "" ? null : JSON.parse(text);
    if (body && typeof body === "object" && !Array.isArray(body)) Object.assign(all, body);
  } catch {
    // A body that is not JSON carries no input.
  }
  const bool = (v: unknown): boolean => (typeof v === "boolean" ? v : typeof v === "number" ? v === 1 : typeof v === "string" && ["1", "true", "on", "yes"].includes(v.trim().toLowerCase()));
  return { force: bool(all.force), instantDeploy: bool(all.instant_deploy) };
}
