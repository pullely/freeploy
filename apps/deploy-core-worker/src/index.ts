// deploy-core-worker: the deploy bounded context (freeploy-coolify-parity DP2).
// Never public: api-edge forwards /v1/organizations/{org}/deploy/* here after
// resolving the actor. Every database access goes through withOrg()
// (@saas/db/deploy), which confines the transaction to one org with
// Postgres row-level security.
//
// DP-277: what an isolate starts with is kept to what a console request needs; the cron tick (scheduled.ts), the
// Workflows (workflow-entrypoints.ts) and the route families (router.ts) load their modules when first used.
import type { Env } from "./env.js";
import { appendTimingsToResponse, createTimings } from "@saas/contracts/timing";
import { prefixedSink, runWithTimingSink } from "@saas/db/hyperdrive";
import { route } from "./router.js";
import { bindPlatformGithub } from "./sources/platform-github.js";

export { SshSession } from "./ssh-session.js";
// DP-128 (SERVER_INSTALL_WORKFLOW) and DP-131 (DEPLOYMENT_WORKFLOW), where SSH_SESSION is (stage). DP-277: thin
// entrypoints that load the real classes on a run, so a console request's isolate does not start them.
export { ServerInstallWorkflow, ApplicationDeploymentWorkflow } from "./workflow-entrypoints.js";

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    // DP-246: the Freeploy GitHub App's installation tokens come from integrations-worker over INTEGRATIONS_WORKER.
    bindPlatformGithub(env);
    // DP-274: the request's own Server-Timing entries, `dc_`-prefixed: membership's and policy's calls with their own
    // entries, the database's connect, transactions and queries (@saas/db/hyperdrive's timing sink), and the total.
    const timings = createTimings();
    const started = Date.now();
    const response = await runWithTimingSink(prefixedSink(timings, "dc_"), () => route(request, env));
    timings.add("dc_total", Date.now() - started);
    return appendTimingsToResponse(response, timings, (r) => new Response(r.body, r));
  },
  // The cron tick: the server checks, backups, cleanups and the other scheduled jobs (scheduled.ts).
  async scheduled(controller: ScheduledController, env: Env): Promise<void> {
    bindPlatformGithub(env);
    const { runScheduled } = await import("./scheduled.js");
    await runScheduled(controller, env);
  },
} satisfies ExportedHandler<Env>;
