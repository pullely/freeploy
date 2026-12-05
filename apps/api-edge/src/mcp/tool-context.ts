// Derived from coollabsio/coolify@91b7e3e:app/Mcp/Concerns/{ResolvesTeam,ChecksTokenAbilities}.php and
// bootstrap/helpers/audit.php (auditLog) (Apache-2.0), modified.
//
// What a tool running at the edge knows of its call (the token, the request) and ResolvesTeam's helpers: the ability
// check, the confirm check, and the `mcp.tool.called` audit line every tool call writes.
import { errorResponse, tokenCan, type McpTokenFacts, type ToolResponse } from "@saas/contracts/coolify-mcp";
import type { ApiV1Deps, ResolvedOk } from "../api-v1/index.js";
import { writeEdgeAuditLine, type McpToolAuditEvent } from "../api-v1/audit.js";
import type { LimiterStore } from "../api-v1/limiters.js";
import type { Env } from "../env.js";

export interface ToolCall {
  request: Request;
  env: Env;
  requestId: string;
  token: ResolvedOk;
  facts: McpTokenFacts;
  limiter: LimiterStore;
  now: number;
  ip: string;
  deps?: ApiV1Deps | undefined;
  /** The names of the tools this token sees (onlyVisibleTools()). */
  visible: () => ReadonlySet<string>;
}

/** ResolvesTeam::auditMcpTool(): auditLog('mcp.tool.called', { tool, team_id, outcome, …context }) — the team is the line's org. */
export async function auditMcpTool(call: ToolCall, tool: string | null, outcome: "success" | "error" | "denied", context: Record<string, unknown> = {}): Promise<void> {
  await writeEdgeAuditLine(call.request, call.env, call.requestId, call.limiter, call.now, call.ip, {
    event: "mcp.tool.called",
    context: { tool: tool || "unknown", outcome, ...context },
    orgId: call.token.orgId,
    userId: call.token.userId,
  });
}

/** auditLog($event, $context) from a tool's handle() (Deploy's mcp.deploy, …): the line's org is the team. */
export async function auditTool(call: ToolCall, event: McpToolAuditEvent, context: Record<string, unknown>): Promise<void> {
  await writeEdgeAuditLine(call.request, call.env, call.requestId, call.limiter, call.now, call.ip, { event, context, orgId: call.token.orgId, userId: call.token.userId });
}

/**
 * ResolvesTeam::ensureAbility(): null when the token may, else the error (audited as denied). The token already passed
 * auth:sanctum and api.token.team (tokenWithinCreatorAccess) at the endpoint.
 */
export async function ensureAbility(call: ToolCall, ability = "read", tool: string | null = null): Promise<ToolResponse | null> {
  if (tokenCan(call.facts, ability)) return null;
  await auditMcpTool(call, tool, "denied", { reason: "missing_ability", required_ability: ability });
  return errorResponse(`Missing required permissions: ${ability}`);
}

/** FILTER_VALIDATE_BOOLEAN: true for true, 1, "1", "true", "on", "yes" (any case, trimmed). */
export function filterBool(value: unknown): boolean {
  if (value === true) return true;
  if (typeof value === "number") return value === 1;
  if (typeof value === "string") return ["1", "true", "on", "yes"].includes(value.trim().toLowerCase());
  return false;
}

/** ResolvesTeam::ensureConfirmed(): destructive tools need confirm=true. */
export async function ensureConfirmed(call: ToolCall, tool: string, args: Record<string, unknown>, action: string): Promise<ToolResponse | null> {
  if (filterBool(args.confirm)) return null;
  return mcpError(call, tool, `${action} requires confirm=true.`);
}

/** ResolvesTeam::mcpSuccess() */
export async function mcpSuccess(call: ToolCall, tool: string, response: ToolResponse, context: Record<string, unknown> = {}): Promise<ToolResponse> {
  await auditMcpTool(call, tool, "success", context);
  return response;
}

/** ResolvesTeam::mcpError() */
export async function mcpError(call: ToolCall, tool: string, message: string, context: Record<string, unknown> = {}): Promise<ToolResponse> {
  await auditMcpTool(call, tool, "error", { ...context, reason: message });
  return errorResponse(message);
}
