// Derived from coollabsio/coolify@91b7e3e:app/Mcp/Tools/Deploy.php (Apache-2.0), modified.
//
// freeploy-mcp-server MC3 (mc3-lifecycle): Deploy::handle(). The ability and the arguments are checked here; a deploy
// by tag runs the REST API's deploy route through the REST bridge (deployByTag(), as Coolify's callRestApi()), and a
// deploy by uuid runs in deploy-core-worker (apps/deploy-core-worker/src/mcp/tools/lifecycle.ts).
import { respond, type McpToolDefinition, type ToolResponse } from "@saas/contracts/coolify-mcp";
import { callRestApi, RestBridgeError } from "../rest-bridge.js";
import { auditTool, ensureAbility, ensureConfirmed, filterBool, mcpError, mcpSuccess, type ToolCall } from "../tool-context.js";
import type { EdgeTool } from "../registry.js";
import { answerNative, runNative } from "./native.js";

/** CancelPreviousDeployments::tryFrom()'s cases. */
const CANCEL_PREVIOUS = ["none", "queued", "building"];

/** (string) of a request value. */
const strCast = (v: unknown): string => (v === null || v === undefined || v === false ? "" : v === true ? "1" : typeof v === "object" ? "Array" : String(v));
const given = (v: unknown): boolean => v !== null && v !== undefined && v !== "";

export function deployTool(def: McpToolDefinition): EdgeTool {
  return {
    def,
    async handle(args: Record<string, unknown>, call: ToolCall): Promise<ToolResponse> {
      const denied = await ensureAbility(call, "deploy", def.name);
      if (denied) return denied;
      const hasUuid = given(args.uuid);
      const hasTag = given(args.tag);
      if (hasUuid === hasTag) return mcpError(call, def.name, "Give exactly one of uuid or tag.");
      const cancelPrevious = strCast(args.cancel_previous ?? "none").trim().toLowerCase();
      if (!CANCEL_PREVIOUS.includes(cancelPrevious)) return mcpError(call, def.name, "cancel_previous must be one of: none, queued, building.");
      if (hasTag) return deployByTag(def, args, cancelPrevious, call);
      if (typeof args.uuid !== "string") return mcpError(call, def.name, "uuid argument is required.");
      return answerNative(def.name, await runNative(def.name, def.worker, args, call), call);
    },
  };
}

/** Deploy::deployByTag(): every resource of the team with the tag, through the REST deploy route. */
async function deployByTag(def: McpToolDefinition, args: Record<string, unknown>, cancelPrevious: string, call: ToolCall): Promise<ToolResponse> {
  const tag = args.tag;
  if (typeof tag !== "string") return mcpError(call, def.name, "tag must be a string.");
  if (args.pull_request_id !== null && args.pull_request_id !== undefined) return mcpError(call, def.name, "pull_request_id cannot be used with tag.");
  const unconfirmed = await ensureConfirmed(call, def.name, args, "deploy by tag");
  if (unconfirmed) return unconfirmed;

  const force = filterBool(args.force);
  let result;
  try {
    result = await callRestApi(call, "POST", "deploy", {}, { tag, force, cancel_previous: cancelPrevious });
  } catch (e) {
    if (e instanceof RestBridgeError) return mcpError(call, def.name, e.message, { tag });
    throw e;
  }
  const body = typeof result.body === "object" && result.body !== null && !Array.isArray(result.body) ? (result.body as Record<string, unknown>) : {};
  const context = { tag, status: result.status };
  if (result.status >= 400) return mcpError(call, def.name, body.message === undefined || body.message === null ? "Request failed." : String(body.message), context);

  await auditTool(call, "mcp.deploy", { tag, force_rebuild: force });
  return mcpSuccess(call, def.name, respond({ ok: true, tag, force, messages: body.message ?? [], deployments: body.details ?? [] }, [], null, call.visible()), context);
}
