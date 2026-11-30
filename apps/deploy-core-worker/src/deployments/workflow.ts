// The Cloudflare Workflow that runs one deployment (design.md: a Coolify job is a Workflow instance), bound as
// DEPLOYMENT_WORKFLOW (wrangler.template.jsonc, stage) with SSH_SESSION and exported from src/index.ts (DP-131).
// handlers/deployments.ts and the API's deploy start an instance for every deployment that starts (their `dispatch`).
//
// One instance runs one deployment: runDeploymentJob() (job.ts), one `step.do` for each of the engine's steps and a
// `step.sleep` for each of its waits.
import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import { createSqlExecutor } from "@saas/db/hyperdrive";
import type { Env } from "../env.js";
import { sessionFetcher } from "../ssh-session.js";
import { runDeploymentJob, type DeploymentWorkflowParams } from "./job.js";

export type { DeploymentWorkflowParams } from "./job.js";

/** What the Workflow can start: another instance of itself. */
export interface DeploymentWorkflowBinding {
  create(options: { id: string; params: DeploymentWorkflowParams }): Promise<unknown>;
}

/** A deployment may run for an hour (the server's deployment timeout); a step that hangs is not retried into a second run of its commands. */
const STEP = { retries: { limit: 0, delay: 1000 }, timeout: "60 minutes" } as const;

export class ApplicationDeploymentWorkflow extends WorkflowEntrypoint<Env, DeploymentWorkflowParams> {
  async run(event: WorkflowEvent<DeploymentWorkflowParams>, step: WorkflowStep): Promise<{ thrown: string | null }> {
    const env = this.env;
    if (!env.PLATFORM_DB || !env.SSH_SESSION) throw new Error("The deployment Workflow needs PLATFORM_DB and SSH_SESSION.");
    const db = env.PLATFORM_DB;
    const sessions = env.SSH_SESSION;
    return runDeploymentJob(
      {
        do: (name, fn) => step.do(name, STEP, fn),
        sleep: (name, seconds) => step.sleep(name, seconds * 1000),
      },
      {
        db: () => createSqlExecutor(db),
        executorFetch: (serverUuid) => sessionFetcher(sessions, serverUuid),
        secret: env.DEPLOY_ENCRYPTION_KEY,
        dispatch: async (params) => {
          await env.DEPLOYMENT_WORKFLOW?.create({ id: params.deploymentUuid, params });
        },
      },
      event.payload,
    );
  }
}
