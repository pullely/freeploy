// Derived from coollabsio/coolify@91b7e3e:app/Http/Middleware/EnsureMcpEnabled.php and app/Models/InstanceSettings.php
// (Apache-2.0), modified.
//
// freeploy-mcp-server: api-edge's mcp.enabled asks here for row 0's is_mcp_server_enabled (the switch DP-107's
// POST /api/v1/mcp/{enable,disable} stores; off by default, as Coolify's column is). GET only, over the service binding.
import type { Env } from "../env.js";
import { runPlatformMoreAsAdmin, type PlatformMoreRunner } from "../handlers/platform-settings-more.js";

export { MCP_ENABLED_INTERNAL_PATH } from "./paths.js";

/** InstanceSettings::get()->is_mcp_server_enabled, as `{"enabled":bool}`; 503 when it cannot be read. */
export async function handleMcpEnabled(env: Env, runner: PlatformMoreRunner = runPlatformMoreAsAdmin): Promise<Response> {
  if (!env.PLATFORM_DB && runner === runPlatformMoreAsAdmin) return Response.json({ enabled: false }, { status: 503 });
  try {
    const row = await runner(env, (s) => s.mcp.load());
    return Response.json({ enabled: row.is_mcp_server_enabled === true });
  } catch {
    return Response.json({ enabled: false }, { status: 503 });
  }
}
