// DP-277: what deploy-core-worker's isolate starts with. The Workflow classes index.ts exports are thin entrypoints
// that load the real ones on a run and run them with the instance's env; the router loads a route family's handlers on
// its first request; the route paths live in routes.ts and are the same objects the handler modules export.
import { ApplicationDeploymentWorkflow, ServerInstallWorkflow } from "@deploy-core-worker/workflow-entrypoints";
import * as routes from "@deploy-core-worker/routes";
import { ORG_DEPLOY_DASHBOARD_RE } from "@deploy-core-worker/handlers/dashboard";
import { TERMINAL_PAGE_RE, TERMINAL_WS_RE } from "@deploy-core-worker/handlers/terminal";
import { ENVIRONMENT_RESOURCE_PAGES } from "@deploy-core-worker/handlers/applications";
import { route } from "@deploy-core-worker/router";
import type { Env } from "@deploy-core-worker/env";

const event = (payload: unknown) => ({ payload, timestamp: new Date(), instanceId: "i" }) as never;
const step = { do: async () => "", sleep: async () => undefined } as never;

describe("deploy-core-worker's start-up (DP-277)", () => {
  it("the Workflow entrypoints run the real Workflows with the instance's env", async () => {
    const install = new ServerInstallWorkflow({} as never, {} as Env);
    await expect(install.run(event({ kind: "check" }), step)).rejects.toThrow("The installation Workflow needs PLATFORM_DB.");
    // The deployment Workflow's modules reach @cloudflare/containers, which jest cannot load (an ESM package): only its
    // shape is checked here; both entrypoints share asImplementation().
    expect(typeof new ApplicationDeploymentWorkflow({} as never, {} as Env).run).toBe("function");
  });

  it("DP-322: a Sysbox installation's instance answers its activity (the log the page's monitor shows)", async () => {
    const install = new ServerInstallWorkflow({} as never, { PLATFORM_DB: { connectionString: "postgres://unused" }, SSH_SESSION: {} } as unknown as Env);
    const answer = { ran: true, message: null, output: "Installing Sysbox 0.7.1\nDone." };
    const answering = { do: async () => JSON.stringify(answer), sleep: async () => undefined } as never;
    const output = await install.run(event({ kind: "sysbox-install", orgId: "org", serverId: "1", architecture: "amd64", daemonConfig: null }), answering);
    expect(output).toEqual(answer);
  });

  it("the handler modules export the router's paths", () => {
    expect(ORG_DEPLOY_DASHBOARD_RE).toBe(routes.ORG_DEPLOY_DASHBOARD_RE);
    expect(TERMINAL_PAGE_RE).toBe(routes.TERMINAL_PAGE_RE);
    expect(TERMINAL_WS_RE).toBe(routes.TERMINAL_WS_RE);
    expect(ENVIRONMENT_RESOURCE_PAGES).toBe(routes.ENVIRONMENT_RESOURCE_PAGES);
  });

  it("a route family is loaded on its first request and answers as before", async () => {
    const res = await route(new Request("https://deploy-core.internal/health"), { ENVIRONMENT: "test" } as Env);
    expect(res.status).toBeLessThan(500);
    const unknown = await route(new Request("https://deploy-core.internal/v1/nothing-here"), { ENVIRONMENT: "test" } as Env);
    expect(unknown.status).toBe(404);
  });
});
