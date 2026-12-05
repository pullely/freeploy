// Derived from coollabsio/coolify@91b7e3e:app/Mcp/Concerns/{ResolvesTeam,BuildsResponse}.php (Apache-2.0), modified.
//
// A native tool (design.md §2.2): ensureAbility() here, the queries in deploy-core-worker
// (POST /v1/internal/mcp/{org}/tools/{tool}), then respond() — whose `_actions` keep only the tools this token sees —
// and mcpSuccess()/mcpError()'s audit line here.
import { fromWire, mcpToolInternalPath, respond, type McpToolDefinition, type NativeToolRequest, type NativeToolResult, type ToolResponse } from "@saas/contracts/coolify-mcp";
import { auditTool, ensureAbility, filterBool, mcpError, mcpSuccess, type ToolCall } from "../tool-context.js";
import type { EdgeTool } from "../registry.js";
import { MCP_TOOL_AUDIT_EVENTS, type McpToolAuditEvent } from "../../api-v1/audit.js";

/** The tool's run failed in deploy-core: laravel/mcp answers its generic error (protocol.ts). */
export class NativeToolUnavailable extends Error {}

/**
 * Runs native tool `tool` in the worker that holds its rows: deploy-core-worker (the default) or identity-worker (the
 * team tools, whose rows are the organization's members).
 */
export async function runNative(tool: string, where: McpToolDefinition["worker"], args: Record<string, unknown>, call: ToolCall): Promise<NativeToolResult> {
  const [worker, host, binding] = where === "identity" ? [call.env.IDENTITY_WORKER, "identity.internal", "IDENTITY_WORKER"] : [call.env.DEPLOY_CORE_WORKER, "deploy-core.internal", "DEPLOY_CORE_WORKER"];
  if (!worker) throw new NativeToolUnavailable(`${binding} is not bound`);
  const body: NativeToolRequest = { args, can_read_sensitive: call.token.canReadSensitive, abilities: [...call.token.abilities], visible_tools: [...call.visible()] };
  const res = await worker.fetch(`https://${host}${mcpToolInternalPath(call.token.orgId, tool)}`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-request-id": call.requestId, "x-actor-subject-id": call.token.userId, "x-actor-subject-type": "user" },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new NativeToolUnavailable(`${host} answered ${res.status} for ${tool}`);
  return fromWire(await res.json()) as NativeToolResult;
}

/**
 * An argument that, when FILTER_VALIDATE_BOOLEAN-true, needs one more ability: checked right after the tool's own, before
 * any query (GetDeployment: include_log_summary needs read:sensitive).
 */
const ABILITY_FLAGS: Record<string, readonly [argument: string, ability: string]> = {
  get_deployment: ["include_log_summary", "read:sensitive"],
};

export function nativeTool(def: McpToolDefinition): EdgeTool {
  return {
    def,
    async handle(args: Record<string, unknown>, call: ToolCall): Promise<ToolResponse> {
      const denied = await ensureAbility(call, def.ability ?? "read", def.name);
      if (denied) return denied;
      const flag = ABILITY_FLAGS[def.name];
      if (flag && filterBool(args[flag[0]])) {
        const flagDenied = await ensureAbility(call, flag[1], def.name);
        if (flagDenied) return flagDenied;
      }
      return answerNative(def.name, await runNative(def.name, def.worker, args, call), call);
    },
  };
}

/** mcpError(), or the tool's own auditLog() line and then mcpSuccess() with respond()'s envelope. */
export async function answerNative(tool: string, result: NativeToolResult, call: ToolCall): Promise<ToolResponse> {
  if (!result.ok) return mcpError(call, tool, result.error, result.context ?? {});
  // Only the lines a tool's handle() writes (deploy-core answers them; any other is not written).
  const audit = result.audit;
  if (audit && (MCP_TOOL_AUDIT_EVENTS as readonly string[]).includes(audit.event)) await auditTool(call, audit.event as McpToolAuditEvent, audit.context);
  return mcpSuccess(call, tool, respond(result.data, result.actions ?? [], result.pagination ?? null, call.visible()), result.context ?? {});
}
