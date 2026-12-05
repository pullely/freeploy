// freeploy-mcp-server: how api-edge runs a native tool in deploy-core-worker (design.md §2.2).
//
// api-edge keeps what belongs to the token: ensureAbility(), the `_actions` a token may see (respond()'s filter) and
// the mcp.tool.called line. deploy-core-worker runs the tool's queries in the org's transaction and answers what
// handle() would put in respond() and in mcpSuccess()/mcpError()'s context.
import type { McpAction, McpPagination } from "./response.js";

/** POST {args, can_read_sensitive, abilities}: one native tool's run. */
export const MCP_TOOL_INTERNAL_RE = /^\/v1\/internal\/mcp\/(org_[0-9a-f]{32})\/tools\/([a-z_]+)$/;
export const mcpToolInternalPath = (orgPublicId: string, tool: string): string => `/v1/internal/mcp/${orgPublicId}/tools/${tool}`;

export interface NativeToolRequest {
  args: Record<string, unknown>;
  can_read_sensitive: boolean;
  abilities: string[];
  /** onlyVisibleTools(): the names of the tools the token sees, for a tool whose data suggests others (get_logs' next_tools). */
  visible_tools?: string[];
}

/** mcpSuccess($request, $this->respond($data, $actions, $pagination), $context) or mcpError($request, $message, $context). */
export type NativeToolResult =
  | {
      ok: true;
      data: unknown;
      actions?: McpAction[];
      pagination?: McpPagination | null;
      context?: Record<string, unknown>;
      /** auditLog($event, $context) that handle() writes before mcpSuccess() (Deploy's mcp.deploy, …); api-edge writes it. */
      audit?: { event: string; context: Record<string, unknown> };
    }
  | { ok: false; error: string; context?: Record<string, unknown> };
