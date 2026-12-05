// Derived from coollabsio/coolify@91b7e3e:app/Mcp/Servers/CoolifyServer.php (TOOLS, toolsForCurrentActor) and
// app/Mcp/Tools/CoolifyHelp.php (visibleTools) (Apache-2.0), modified.
//
// The tools /mcp serves, by name: each with its shared definition (packages/contracts/src/coolify-mcp/) and the
// handler that runs it. A tool of CoolifyServer::TOOLS that is not in EDGE_TOOLS yet is not served (the milestones of
// specs/epics/freeploy-mcp-server add them).
import {
  NATIVE_READ_TOOLS,
  REST_READ_TOOLS,
  RESOURCE_WRITE_TOOLS,
  CONFIG_WRITE_TOOLS,
  INFRASTRUCTURE_WRITE_TOOLS,
  LIFECYCLE_NATIVE_TOOLS,
  LIFECYCLE_REST_TOOLS,
  availableActions,
  eligible,
  helpSummary,
  isReadOnly,
  toolsForActor,
  type HelpTool,
  type McpTokenFacts,
  type McpToolDefinition,
  type ToolResponse,
} from "@saas/contracts/coolify-mcp";
import type { ToolCall } from "./tool-context.js";
import { coolifyHelpTool } from "./tools/coolify-help.js";
import { nativeTool } from "./tools/native.js";
import { restActionTool } from "./tools/rest-action.js";
import { controlTool, deployTool } from "./tools/lifecycle.js";

export interface EdgeTool {
  def: McpToolDefinition;
  handle(args: Record<string, unknown>, call: ToolCall): Promise<ToolResponse>;
}

/** The served tools, by name. */
export function edgeTools(): Record<string, EdgeTool> {
  const tools: Record<string, EdgeTool> = { [coolifyHelpTool.def.name]: coolifyHelpTool };
  for (const def of NATIVE_READ_TOOLS) tools[def.name] = nativeTool(def);
  for (const def of [...REST_READ_TOOLS, ...RESOURCE_WRITE_TOOLS, ...CONFIG_WRITE_TOOLS, ...INFRASTRUCTURE_WRITE_TOOLS, ...LIFECYCLE_REST_TOOLS]) tools[def.name] = restActionTool(def);
  // Deploy's and Control's handle() check their arguments and run a deploy by tag and a service part's control at the
  // edge; cancel_deployment is a plain native tool.
  for (const def of LIFECYCLE_NATIVE_TOOLS) tools[def.name] = def.name === "deploy" ? deployTool(def) : def.name === "control" ? controlTool(def) : nativeTool(def);
  return tools;
}

/** CoolifyServer::toolsForCurrentActor(), then Primitive::eligibleForRegistration(): the tools this token sees, in order. */
export function visibleTools(facts: McpTokenFacts): EdgeTool[] {
  const tools = edgeTools();
  return toolsForActor(facts.coversWholeTeam)
    .map((name) => tools[name])
    .filter((t): t is EdgeTool => t !== undefined && eligible(t.def, facts));
}

/** CoolifyHelp::visibleTools(): name → summary, read_only, and a RestActionTool's available action names. */
export function visibleHelpTools(facts: McpTokenFacts): Record<string, HelpTool> {
  return Object.fromEntries(
    visibleTools(facts).map((t) => [
      t.def.name,
      { summary: helpSummary(t.def.description), read_only: isReadOnly(t.def), actions: t.def.rest ? Object.keys(availableActions(t.def.rest, facts)) : null },
    ]),
  );
}
