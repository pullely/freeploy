// Derived from coollabsio/coolify@91b7e3e:app/Http/Middleware/EnsureMcpEnabled.php and app/Models/InstanceSettings.php
// (Apache-2.0), modified.
//
// freeploy-mcp-server: api-edge's mcp.enabled asks here for row 0's is_mcp_server_enabled (the switch DP-107's
// POST /api/v1/mcp/{enable,disable} stores; off by default, as Coolify's column is), and whether the instance has a
// GitHub App (ListGithubRepositories/ListGithubBranches::shouldRegister(): GithubApp::query()->exists(), every team's).
// GET only, over the service binding.
import { createSqlExecutor } from "@saas/db/hyperdrive";
import { asPlatformAdmin } from "@saas/db/deploy";
import type { Env } from "../env.js";
import { runPlatformMoreAsAdmin, type PlatformMoreRunner } from "../handlers/platform-settings-more.js";

export { MCP_ENABLED_INTERNAL_PATH } from "./paths.js";

/** GithubApp::query()->exists(): any team's App, read as the platform. */
export const githubAppExists = async (env: Env): Promise<boolean> => {
  const db = createSqlExecutor(env.PLATFORM_DB!);
  try {
    return await asPlatformAdmin(db, async (tx) => (await tx.execute("SELECT 1 FROM deploy.github_apps LIMIT 1")).rows.length > 0);
  } finally {
    await db.dispose();
  }
};

/**
 * InstanceSettings::get()->is_mcp_server_enabled and GithubApp::query()->exists(), as
 * `{"enabled":bool,"github_app_exists":bool}`; 503 when they cannot be read.
 */
export async function handleMcpEnabled(env: Env, runner: PlatformMoreRunner = runPlatformMoreAsAdmin, githubApps: (env: Env) => Promise<boolean> = githubAppExists): Promise<Response> {
  if (!env.PLATFORM_DB && (runner === runPlatformMoreAsAdmin || githubApps === githubAppExists)) return Response.json({ enabled: false }, { status: 503 });
  try {
    const row = await runner(env, (s) => s.mcp.load());
    const enabled = row.is_mcp_server_enabled === true;
    // Only an enabled instance registers tools; a disabled one answers 404 without asking.
    return Response.json({ enabled, github_app_exists: enabled ? await githubApps(env) : false });
  } catch {
    return Response.json({ enabled: false }, { status: 503 });
  }
}
