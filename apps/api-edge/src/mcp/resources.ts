// Derived from coollabsio/coolify@91b7e3e:app/Mcp/Resources/InfrastructureOverviewResource.php (Apache-2.0), modified.
//
// CoolifyServer's resources: coolify://overview — ensureAbility('read') here, the servers and projects in
// deploy-core-worker (native tool overview_resource), then json_encode(JSON_PRETTY_PRINT) as the resource's text.
import { COOLIFY_OVERVIEW_RESOURCE, phpPrettyJson, resourceListEntry, type McpResourceDefinition } from "@saas/contracts/coolify-mcp";
import type { McpServerResource } from "./protocol.js";
import { ensureAbility, type ToolCall } from "./tool-context.js";
import { runNative } from "./tools/native.js";

type Json = Record<string, unknown>;

/** A fixed (non-template) resource whose text is `read()`'s. */
function fixedResource(def: McpResourceDefinition, read: () => Promise<{ text: string } | { error: string }>): McpServerResource {
  const uri = def.uri ?? "";
  return {
    uri,
    uriTemplate: null,
    toArray: () => resourceListEntry(def) as Json,
    matches: (u) => u === uri,
    async handle(u) {
      const r = await read();
      if ("error" in r) return r;
      // Resource::toArray() content: Text::toResource()
      return { contents: [{ text: r.text, uri: u, mimeType: def.mimeType }] };
    },
  };
}

/** InfrastructureOverviewResource */
export function overviewResource(call: ToolCall): McpServerResource {
  return fixedResource(COOLIFY_OVERVIEW_RESOURCE, async () => {
    const denied = await ensureAbility(call, "read", COOLIFY_OVERVIEW_RESOURCE.name);
    if (denied) return { error: denied.text };
    const result = await runNative("overview_resource", "deploy", {}, call);
    if (!result.ok) return { error: result.error };
    return { text: phpPrettyJson(result.data) };
  });
}

/** CoolifyServer::$resources */
export function edgeResources(call: ToolCall): McpServerResource[] {
  return [overviewResource(call)];
}
