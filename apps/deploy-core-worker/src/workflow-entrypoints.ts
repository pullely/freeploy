// The two Workflow classes index.ts exports, as thin entrypoints (DP-277). A Workflow class must be exported by the
// Worker's main module, and exporting the real ones made their modules — the deployment engine, the server jobs, the
// image scans, the notifications: most of the bundle — part of every isolate's start-up, the console's requests
// included. These load the real class (deployments/workflow.ts, servers/install-workflow.ts) on an instance's first
// run and run its `run` with this instance's env and ctx, so the Workflows behave as before.
import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import type { Env } from "./env.js";
import type { DeploymentWorkflowInstanceParams } from "./deployments/workflow.js";
import type { ServerWorkflowParams } from "./servers/install-sql.js";

/** An instance of `Impl` sharing `shell`'s env and ctx: Impl's run (and the methods it calls) see what the runtime gave. */
function asImplementation<T extends object>(Impl: { prototype: T }, shell: object): T {
  const { env, ctx } = shell as unknown as { env: unknown; ctx: unknown };
  return Object.assign(Object.create(Impl.prototype) as T, { env, ctx });
}

// DP-131: bound as DEPLOYMENT_WORKFLOW where SSH_SESSION is (stage).
export class ApplicationDeploymentWorkflow extends WorkflowEntrypoint<Env, DeploymentWorkflowInstanceParams> {
  async run(event: WorkflowEvent<DeploymentWorkflowInstanceParams>, step: WorkflowStep): Promise<unknown> {
    const { ApplicationDeploymentWorkflow: Impl } = await import("./deployments/workflow.js");
    return Impl.prototype.run.call(asImplementation(Impl, this), event, step);
  }
}

// DP-128: bound as SERVER_INSTALL_WORKFLOW where SSH_SESSION is (stage).
export class ServerInstallWorkflow extends WorkflowEntrypoint<Env, ServerWorkflowParams> {
  async run(event: WorkflowEvent<ServerWorkflowParams>, step: WorkflowStep): Promise<unknown> {
    const { ServerInstallWorkflow: Impl } = await import("./servers/install-workflow.js");
    return Impl.prototype.run.call(asImplementation(Impl, this), event, step);
  }
}
