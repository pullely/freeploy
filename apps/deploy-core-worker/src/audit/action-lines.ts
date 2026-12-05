// Derived from coollabsio/coolify@91b7e3e:app/Livewire/Concerns/ManagesServerPackageUpdates.php (rebootServer,
// auditPatchAction), app/Livewire/Server/Security/Patches.php (applyAutomaticSecurityUpdates),
// app/Livewire/Server/Delete.php (removeSshKey), app/Http/Controllers/Api/ServersController.php (delete_server's SSH
// key), app/Http/Middleware/{ApiAbility,EnsureTokenBelongsToCurrentTeamMember}.php and bootstrap/helpers/audit.php
// (auditLog) (Apache-2.0), modified.
//
// DP-340: the lines an action writes while it runs, whatever its answer — above all the failure lines (`result:
// failed`) Coolify writes in a catch before it shows the error. request-audit.ts writes a line once the request has
// succeeded; these are recorded by the handler on its request (recordAuditLine()) and written by route() right after the
// handler answered (writeRecordedLines()), before the request's own line, as Coolify writes them before the action's
// end. Like Coolify's (no transaction is open in a Livewire action), they are written outside the request's
// transaction, so a rollback keeps them.
//
// Also here: api-edge's token denials (`api.auth.ability_denied`, `api.auth.token_exceeds_access`), which the edge
// sends to POST /v1/internal/api-v1-audit/{org} over its existing DEPLOY_CORE_WORKER binding (no new binding).
import type { SqlExecutor } from "@saas/db/hyperdrive";
import type { AuditActor, AuditContext, AuditLevel, AuditSink } from "./audit-log.js";

export interface RecordedLine {
  event: string;
  context: AuditContext;
  level: AuditLevel;
}

const recorded = new WeakMap<Request, RecordedLine[]>();

/** auditLog($event, $context, $level) inside an action: kept for the request until route() writes it. */
export function recordAuditLine(request: Request, event: string, context: AuditContext, level: AuditLevel = "info"): void {
  const lines = recorded.get(request) ?? [];
  lines.push({ event, context, level });
  recorded.set(request, lines);
}

/** A handler's way to record a line on its request. */
export type AuditRecorder = (event: string, context: AuditContext, level?: AuditLevel) => void;
export const auditRecorder =
  (request: Request): AuditRecorder =>
  (event, context, level) =>
    recordAuditLine(request, event, context, level);

/** The request's recorded lines, in their order, once; best effort (a failed write never fails the request). */
export async function writeRecordedLines(request: Request, sink: AuditSink, actor: AuditActor): Promise<void> {
  const lines = recorded.get(request);
  if (!lines) return;
  recorded.delete(request);
  for (const line of lines) {
    try {
      await sink(actor, line.event, line.context, line.level);
    } catch {
      // Audit failures must not interrupt the action.
    }
  }
}

/** class_basename($e): every failure these actions audit is instant_remote_process()'s or the action's RuntimeException. */
export const FAILED_ACTION_ERROR = "RuntimeException";

/**
 * removeSshKey()'s and ServersController's $context without team_id (the line's org is the team): the server's uuid
 * and name and its private key's uuid, read before the key is removed.
 */
export async function sshKeyRemovedContext(tx: SqlExecutor, serverId: string | number): Promise<AuditContext> {
  const row = (
    await tx.execute<{ uuid: string; name: string | null; private_key_uuid: string | null }>(
      `SELECT s.uuid, s.name, k.uuid AS private_key_uuid FROM deploy.servers s LEFT JOIN deploy.private_keys k ON k.id = s.private_key_id WHERE s.id = $1`,
      [serverId],
    )
  ).rows[0];
  return { server_uuid: row?.uuid ?? null, server_name: row?.name ?? null, private_key_uuid: row?.private_key_uuid ?? null };
}

/**
 * AuthorizedKeys::remove() with its lines: `result: failed` (warning) when it throws, else `removed` or
 * `kept_for_other_server`. Null from `remove` (the server has no private key: Freeploy's, nothing to remove) writes
 * none. Rethrows, so the caller answers its error.
 */
export async function removeSshKeyAudited(event: "ui.server.ssh_key_removed" | "api.server.ssh_key_removed", context: AuditContext, record: AuditRecorder | undefined, remove: () => Promise<boolean | null>): Promise<boolean | null> {
  let removed: boolean | null;
  try {
    removed = await remove();
  } catch (e) {
    record?.(event, { ...context, result: "failed" }, "warning");
    throw e;
  }
  if (removed !== null) record?.(event, { ...context, result: removed ? "removed" : "kept_for_other_server" });
  return removed;
}

/** auditLog()'s info lines of Coolify's MCP tools' handle(). */
export const MCP_TOOL_AUDIT_EVENTS: readonly string[] = ["mcp.deploy", "mcp.deployment.cancelled", "mcp.control"];

/** The lines api-edge may write through POST /v1/internal/api-v1-audit/{org}: its token denials, warnings. */
export const EDGE_AUDIT_EVENTS: readonly string[] = [
  "api.auth.ability_denied",
  "api.auth.token_exceeds_access",
  "api.auth.scope_denied",
  // freeploy-mcp-server: the same lines of a REST route an MCP tool ran (auditLog()'s mcp_rest_bridge rename), and the
  // MCP tools' own line (ResolvesTeam::auditMcpTool()).
  "mcp.auth.ability_denied",
  "mcp.auth.token_exceeds_access",
  "mcp.auth.scope_denied",
  "mcp.tool.called",
  // The lifecycle tools' own auditLog() lines (Deploy, CancelDeployment, Control), written before mcp.tool.called.
  ...MCP_TOOL_AUDIT_EVENTS,
];

/**
 * POST /v1/internal/api-v1-audit/{org} — api-edge's token denial for the org's token, as `{ event, context }`: written
 * with the token's user as the actor. Answers 204 once written, 422 for a line the edge may not write.
 */
export async function handleEdgeAuditLine(request: Request, sink: AuditSink, actor: AuditActor): Promise<Response> {
  if (request.method !== "POST") return new Response(null, { status: 405 });
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return new Response(null, { status: 422 });
  }
  const b = body && typeof body === "object" ? (body as Record<string, unknown>) : {};
  const context = b.context && typeof b.context === "object" && !Array.isArray(b.context) ? (b.context as AuditContext) : null;
  if (typeof b.event !== "string" || !EDGE_AUDIT_EVENTS.includes(b.event) || !context) return new Response(null, { status: 422 });
  // auditLog('mcp.tool.called', …) and the tools' own lines are info; the token denials are warnings.
  const info = b.event === "mcp.tool.called" || MCP_TOOL_AUDIT_EVENTS.includes(b.event);
  const written = await sink(actor, b.event, context, info ? "info" : "warning");
  return new Response(null, { status: written ? 204 : 503 });
}
