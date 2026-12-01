// deploy-core-worker: the deploy bounded context (freeploy-coolify-parity DP2).
// Never public: api-edge forwards /v1/organizations/{org}/deploy/* here after
// resolving the actor. Every database access goes through withOrg()
// (@saas/db/deploy), which confines the transaction to one org with
// Postgres row-level security.
import type { Env } from "./env.js";
import { route } from "./router.js";
import { runMonitoringCron } from "./servers/monitoring.js";

export { SshSession } from "./ssh-session.js";
// DP-128: bound as SERVER_INSTALL_WORKFLOW where SSH_SESSION is (stage).
export { ServerInstallWorkflow } from "./servers/install-workflow.js";
// DP-131: bound as DEPLOYMENT_WORKFLOW where SSH_SESSION is (stage).
export { ApplicationDeploymentWorkflow } from "./deployments/workflow.js";

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    return route(request, env);
  },
  // DP-142: ServerManagerJob — one status check per server, as instances of the server's Workflow
  // (servers/monitoring.ts). The cron is set on stage and prod; without SSH_SESSION and the Workflow it does nothing.
  async scheduled(controller: ScheduledController, env: Env): Promise<void> {
    const summary = await runMonitoringCron(env, new Date(controller.scheduledTime));
    if (summary && (summary.dispatched > 0 || summary.failed > 0)) console.warn(`[scheduled] server checks: ${summary.dispatched} started, ${summary.skipped} skipped (backoff), ${summary.failed} not started`);
  },
} satisfies ExportedHandler<Env>;
