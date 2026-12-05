// Derived from coollabsio/coolify@91b7e3e:app/Mcp/Tools/CoolifyHelp.php (Apache-2.0), modified.
import { COOLIFY_HELP, coolifyHelpData, respond, type ToolResponse } from "@saas/contracts/coolify-mcp";
import { ensureAbility, mcpError, mcpSuccess, type ToolCall } from "../tool-context.js";
import type { EdgeTool } from "../registry.js";
import { visibleHelpTools } from "../registry.js";

/** CoolifyHelp::handle() */
async function handle(args: Record<string, unknown>, call: ToolCall): Promise<ToolResponse> {
  const name = COOLIFY_HELP.name;
  const denied = await ensureAbility(call, "read", name);
  if (denied) return denied;
  const result = coolifyHelpData(args, visibleHelpTools(call.facts));
  if ("error" in result) return mcpError(call, name, result.error);
  return mcpSuccess(call, name, respond(result.data));
}

export const coolifyHelpTool: EdgeTool = { def: COOLIFY_HELP, handle };
