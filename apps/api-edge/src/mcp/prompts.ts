// Derived from coollabsio/coolify@91b7e3e:app/Mcp/Prompts/{TroubleshootApplication,ExplainFailedDeploy}.php and
// laravel/mcp@v1.2.0's Server/Methods/GetPrompt.php (Apache-2.0 and MIT), modified.
//
// CoolifyServer's prompts: Prompt::toArray() for prompts/list, and GetPrompt's answer for prompts/get — the prompt's
// description and its one Response::text() as a user message. Neither prompt checks an ability or reads a row.
import { MCP_PROMPTS, promptListEntry, type McpPromptDefinition } from "@saas/contracts/coolify-mcp";
import type { McpServerPrompt } from "./protocol.js";

export function edgePrompt(def: McpPromptDefinition): McpServerPrompt {
  return {
    name: def.name,
    toArray: () => promptListEntry(def),
    handle: async (args) => ({ description: def.description, messages: [{ role: "user", content: { type: "text", text: def.text(args) } }] }),
  };
}

/** CoolifyServer::$prompts */
export function edgePrompts(): McpServerPrompt[] {
  return MCP_PROMPTS.map(edgePrompt);
}
