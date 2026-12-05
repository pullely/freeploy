// Derived from coollabsio/coolify@91b7e3e:app/Mcp/Tools/RestActionTool.php (Apache-2.0), modified.
//
// A RestActionTool (design.md §2.2): its `action` picks one fixed /api/v1 route, which runs through the REST bridge
// with the REST API's own middleware, validation and policies; the answer is respond()'s envelope, or the REST error.
import { availableActions, phpDefaultJson, respond, type McpToolDefinition, type ToolResponse } from "@saas/contracts/coolify-mcp";
import { callRestApi, RestBridgeError } from "../rest-bridge.js";
import { ensureAbility, ensureConfirmed, mcpError, mcpSuccess, type ToolCall } from "../tool-context.js";
import type { EdgeTool } from "../registry.js";

const isPlainObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isScalar = (v: unknown): v is string | number | boolean => typeof v === "string" || typeof v === "number" || typeof v === "boolean";
/** strval() */
const strval = (v: string | number | boolean): string => (typeof v === "boolean" ? (v ? "1" : "") : String(v));

export function restActionTool(def: McpToolDefinition): EdgeTool {
  const spec = def.rest!;
  return {
    def,
    async handle(args: Record<string, unknown>, call: ToolCall): Promise<ToolResponse> {
      const actionName = args.action;
      if (typeof actionName !== "string" || !Object.hasOwn(spec.actions, actionName)) {
        return mcpError(call, def.name, `action must be one of: ${Object.keys(availableActions(spec, call.facts)).join(", ")}.`);
      }
      const action = spec.actions[actionName]!;

      // Hidden actions still reach this check, so the agent gets the missing ability, not "unknown action".
      const denied = await ensureAbility(call, action.ability, def.name);
      if (denied) return denied;

      if (action.confirm) {
        const unconfirmed = await ensureConfirmed(call, def.name, args, `${def.name} ${actionName}`);
        if (unconfirmed) return unconfirmed;
      }

      let path = action.path ?? "";
      if (action.paths) {
        const resource = args.resource;
        if (typeof resource !== "string" || !Object.hasOwn(action.paths, resource)) return mcpError(call, def.name, `resource must be one of: ${Object.keys(action.paths).join(", ")}.`);
        path = action.paths[resource]!;
      }

      const data = args.data ?? [];
      if (!(isPlainObject(data) || (Array.isArray(data) && data.length === 0))) return mcpError(call, def.name, "data must be a JSON object.");

      const pathParams: Record<string, string | number | boolean> = {};
      for (const param of Object.keys(spec.pathParams)) {
        const value = args[param];
        if (value === null || value === undefined) continue;
        if (!isScalar(value)) return mcpError(call, def.name, `${param} must be a string.`);
        pathParams[param] = value;
      }

      let result;
      try {
        result = await callRestApi(call, action.method, path, pathParams, isPlainObject(data) ? data : {});
      } catch (e) {
        if (e instanceof RestBridgeError) return mcpError(call, def.name, e.message);
        throw e;
      }

      const context: Record<string, unknown> = { action: actionName, resource: args.resource ?? null, status: result.status };
      for (const [k, v] of Object.entries(pathParams)) if (!(k in context)) context[k] = strval(v);

      const body = typeof result.body === "object" && result.body !== null ? (result.body as Record<string, unknown>) : null;
      if (result.status >= 400) {
        const b = isPlainObject(body) ? body : {};
        let message = b.message === undefined || b.message === null ? "Request failed." : String(b.message);
        if (typeof b.errors === "object" && b.errors !== null) message += ` ${phpDefaultJson(b.errors)}`;
        if (typeof b.conflict === "object" && b.conflict !== null) message += ` ${phpDefaultJson({ conflict: b.conflict })}`;
        return mcpError(call, def.name, message, context);
      }
      return mcpSuccess(call, def.name, respond(body ?? [], [], null, call.visible()), context);
    },
  };
}
