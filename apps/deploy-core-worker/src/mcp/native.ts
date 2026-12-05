// Derived from coollabsio/coolify@91b7e3e:app/Mcp/Concerns/ResolvesTeam.php (Apache-2.0), modified.
//
// freeploy-mcp-server: POST /v1/internal/mcp/{org}/tools/{tool} — api-edge runs a native tool here once /mcp has
// resolved the token and checked the tool's ability. The tool runs in one transaction confined to the org (withOrg:
// ResolvesTeam's team scope) and answers what Coolify's handle() would hand to respond() and the audit line.
import type { SqlExecutor } from "@saas/db/hyperdrive";
import { toWire, type NativeToolRequest, type NativeToolResult } from "@saas/contracts/coolify-mcp";
import type { Env } from "../env.js";
import type { SqlRunner } from "../api-v1/context.js";
import type { ProviderNetwork } from "../api-v1/cloud-providers.js";
import { runSql } from "../api-v1/handler.js";
import { serverSettingsContextOf } from "../handlers/server-settings.js";
import type { ServerSettingsContext } from "../servers/settings.js";
import { APPLICATION_TOOLS } from "./tools/applications.js";
import { DATABASE_TOOLS } from "./tools/databases.js";
import { DEPLOYMENT_TOOLS } from "./tools/deployments.js";
import { ORIENTATION_TOOLS } from "./tools/orientation.js";
import { PROJECT_TOOLS } from "./tools/projects.js";
import { SERVER_TOOLS } from "./tools/servers.js";
import { SERVICE_TOOLS } from "./tools/services.js";
import { LOG_TOOLS } from "./tools/logs.js";
import { CONFIG_TOOLS } from "./tools/config.js";
import { GITHUB_TOOLS } from "./tools/github.js";
import { LIFECYCLE_TOOLS } from "./tools/lifecycle.js";

export { MCP_TOOL_INTERNAL_RE } from "@saas/contracts/coolify-mcp";

/** What a native tool knows of its call besides its arguments. */
export interface NativeToolContext {
  canReadSensitive: boolean;
  abilities: readonly string[];
  /** The org's id: what a tool that decrypts a column (the locked values get_service redacts) keys its cipher by. */
  orgId: string;
  /** The org's public id (Coolify's team_id where an answer names it). */
  orgPublicId: string;
  env: Env;
  /** onlyVisibleTools(): the tools the token sees, as api-edge sent them; null when it sent none. */
  visibleTools: ReadonlySet<string> | null;
  /** The org's server settings over the tool's transaction: for a tool that asks a server's Sentinel (get_server_metrics). */
  serverSettings: (tx: SqlExecutor) => ServerSettingsContext;
  /** What GitHub is asked through (list_github_repositories, list_github_branches): the fetch, the sleep and the JWT's clock. */
  providers: ProviderNetwork;
  now: () => Date;
  /**
   * Runs fn once the tool's transaction has committed (ApplicationDeploymentJob::dispatch() after the queue row):
   * what it answers, if anything, replaces the tool's answer.
   */
  afterCommit(fn: () => Promise<NativeToolResult | void>): void;
  /** Another transaction confined to the org, for what runs after the commit. */
  sql<T>(fn: (tx: SqlExecutor) => Promise<T>): Promise<T>;
}

/** What a test replaces: the clock, and the server settings context (its SSH remote). */
export interface NativeToolOptions {
  now?: () => Date;
  serverSettings?: (tx: SqlExecutor, orgId: string, env: Env) => ServerSettingsContext;
  providers?: ProviderNetwork;
}

export type NativeTool = (tx: SqlExecutor, c: NativeToolContext, args: Record<string, unknown>) => Promise<NativeToolResult>;

/**
 * The native tools ported so far (specs/epics/freeploy-mcp-server/inventory/mcp-tools.json), and `overview_resource`:
 * the coolify://overview resource's document, and `application_resource`: coolify://application/{uuid}'s.
 */
export const NATIVE_TOOLS: Record<string, NativeTool> = { ...ORIENTATION_TOOLS, ...SERVER_TOOLS, ...PROJECT_TOOLS, ...APPLICATION_TOOLS, ...DEPLOYMENT_TOOLS, ...DATABASE_TOOLS, ...SERVICE_TOOLS, ...LOG_TOOLS, ...CONFIG_TOOLS, ...GITHUB_TOOLS, ...LIFECYCLE_TOOLS };

const PROVIDER_NETWORK: ProviderNetwork = { fetch: (input, init) => fetch(input, init), sleep: (ms) => new Promise((done) => setTimeout(done, ms)) };

const json = (body: unknown, status = 200) => Response.json(body, { status });

export async function handleMcpTool(request: Request, env: Env, orgId: string, orgPublicId: string, tool: string, runner: SqlRunner = runSql, opts: NativeToolOptions = {}): Promise<Response> {
  if (request.method !== "POST") return json({ message: "Method Not Allowed" }, 405);
  const run = NATIVE_TOOLS[tool];
  if (!run) return json({ message: `Tool [${tool}] not found.` }, 404);
  let body: NativeToolRequest;
  try {
    body = (await request.json()) as NativeToolRequest;
  } catch {
    return json({ message: "Invalid JSON." }, 422);
  }
  const args = body.args && typeof body.args === "object" && !Array.isArray(body.args) ? body.args : {};
  const after: Array<() => Promise<NativeToolResult | void>> = [];
  const context: NativeToolContext = {
    canReadSensitive: body.can_read_sensitive === true,
    abilities: Array.isArray(body.abilities) ? body.abilities.map(String) : [],
    orgId,
    orgPublicId,
    env,
    visibleTools: Array.isArray(body.visible_tools) ? new Set(body.visible_tools.map(String)) : null,
    serverSettings: (tx) => (opts.serverSettings ?? serverSettingsContextOf)(tx, orgId, env),
    providers: opts.providers ?? PROVIDER_NETWORK,
    now: opts.now ?? (() => new Date()),
    afterCommit: (fn) => void after.push(fn),
    sql: (fn) => runner(env, orgId, fn),
  };
  try {
    let result = await runner(env, orgId, (tx) => run(tx, context, args));
    for (const fn of after) result = (await fn()) ?? result;
    // toWire(): an empty PHP object (get_logs' `new \stdClass` args) stays {} once api-edge reads it back.
    return json(toWire(result));
  } catch (e) {
    console.error(JSON.stringify({ msg: "mcp native tool failed", tool, error: e instanceof Error ? e.message : String(e) }));
    return json({ message: "Something went wrong." }, 500);
  }
}
