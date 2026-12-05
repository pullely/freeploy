// Derived from coollabsio/coolify@91b7e3e:app/Mcp/Concerns/{ResolvesTeam,BuildsResponse}.php (Apache-2.0), modified.
//
// A native tool (design.md §2.2): ensureAbility() here, the queries in deploy-core-worker
// (POST /v1/internal/mcp/{org}/tools/{tool}), then respond() — whose `_actions` keep only the tools this token sees —
// and mcpSuccess()/mcpError()'s audit line here.
import { mcpToolInternalPath, respond, type McpToolDefinition, type NativeToolRequest, type NativeToolResult, type ToolResponse } from "@saas/contracts/coolify-mcp";
import { ensureAbility, mcpError, mcpSuccess, type ToolCall } from "../tool-context.js";
import type { EdgeTool } from "../registry.js";

/** The tool's run failed in deploy-core: laravel/mcp answers its generic error (protocol.ts). */
export class NativeToolUnavailable extends Error {}

async function runInDeployCore(def: McpToolDefinition, args: Record<string, unknown>, call: ToolCall): Promise<NativeToolResult> {
  const worker = call.env.DEPLOY_CORE_WORKER;
  if (!worker) throw new NativeToolUnavailable("DEPLOY_CORE_WORKER is not bound");
  const body: NativeToolRequest = { args, can_read_sensitive: call.token.canReadSensitive, abilities: [...call.token.abilities] };
  const res = await worker.fetch(`https://deploy-core.internal${mcpToolInternalPath(call.token.orgId, def.name)}`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-request-id": call.requestId, "x-actor-subject-id": call.token.userId, "x-actor-subject-type": "user" },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new NativeToolUnavailable(`deploy-core answered ${res.status} for ${def.name}`);
  return (await res.json()) as NativeToolResult;
}

export function nativeTool(def: McpToolDefinition): EdgeTool {
  return {
    def,
    async handle(args: Record<string, unknown>, call: ToolCall): Promise<ToolResponse> {
      const denied = await ensureAbility(call, def.ability ?? "read", def.name);
      if (denied) return denied;
      const result = await runInDeployCore(def, args, call);
      if (!result.ok) return mcpError(call, def.name, result.error, result.context ?? {});
      return mcpSuccess(call, def.name, respond(result.data, result.actions ?? [], result.pagination ?? null, call.visible()), result.context ?? {});
    },
  };
}
