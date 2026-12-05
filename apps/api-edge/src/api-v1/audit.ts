// Derived from coollabsio/coolify@91b7e3e:bootstrap/helpers/audit.php (auditLog, auditFailureDeduplicationWindow,
// shouldRecordAuditEvent), app/Http/Middleware/{ApiAbility,EnsureTokenBelongsToCurrentTeamMember}.php and
// app/Exceptions/Handler.php (unauthenticated) (Apache-2.0), modified.
//
// DP-340: the audit lines of Coolify's API middleware, which the edge runs (index.ts):
//
//   api.auth.unauthenticated       Handler::unauthenticated() for an /api/* route auth:sanctum refused:
//                                  { reason: "Unauthenticated.", guards: ["sanctum"] }.
//   api.auth.token_exceeds_access  EnsureTokenBelongsToCurrentTeamMember: { token_id, abilities } (Coolify's team_id
//                                  is the line's org, as in Freeploy's other lines).
//   api.auth.ability_denied        ApiAbility's MissingAbilityException: { required_abilities, token_id, reason }.
//
// Each is a warning, deduplicated as shouldRecordAuditEvent() does: unauthenticated and ability_denied once per five
// minutes for the same fingerprint (the event, the client's IP when there is no token, the reason, the token, the
// required abilities), token_exceeds_access every time. A line of a token's team is written through
// deploy-core-worker's POST /v1/internal/api-v1-audit/{org} — the DEPLOY_CORE_WORKER binding the edge has, so no
// binding is added — into the team's audit log, as deploy-core-worker's other lines. An unauthenticated request has
// no team: Coolify keeps it as an instance event (team_id null) that only its instance admin's log lists; Freeploy has
// no instance audit log and its rows need an org, so the line goes to the edge's log only (Coolify's `audit` log
// channel, which auditLog() writes first).
//
// Not here: ApiAbility's `api.auth.scope_denied` — Freeploy's tokens are always team-wide (identity-worker refuses a
// token limited to projects, environments or resources), so no request can be refused for its scope.
import type { Env } from "../env.js";
import type { LimiterStore } from "./limiters.js";

/** The `mcp.*` names are the same lines of a request the MCP REST bridge ran (auditLog()'s rename). */
export type EdgeAuditEvent =
  | "api.auth.unauthenticated"
  | "api.auth.token_exceeds_access"
  | "api.auth.ability_denied"
  | "mcp.auth.unauthenticated"
  | "mcp.auth.token_exceeds_access"
  | "mcp.auth.ability_denied"
  /** ResolvesTeam::auditMcpTool(): every MCP tool call (apps/api-edge/src/mcp/tool-context.ts). */
  | "mcp.tool.called"
  /** The lifecycle tools' own auditLog() lines (Deploy, CancelDeployment, Control). */
  | McpToolAuditEvent;

export const MCP_TOOL_AUDIT_EVENTS = ["mcp.deploy", "mcp.deployment.cancelled", "mcp.control"] as const;
export type McpToolAuditEvent = (typeof MCP_TOOL_AUDIT_EVENTS)[number];

export interface EdgeAuditLine {
  event: EdgeAuditEvent;
  context: Record<string, unknown>;
  /** The token's team and user; null for an unauthenticated request. */
  orgId: string | null;
  userId: string | null;
}

/** auditFailureDeduplicationWindow() for the edge's lines: seconds, or null when every line is written. */
export function auditDeduplicationWindow(event: string): number | null {
  if (event === "api.auth.unauthenticated" || /^(api|mcp)\.auth\.(ability|scope)_denied$/.test(event)) return 300;
  return null;
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

/** shouldRecordAuditEvent(): the first line per fingerprint in its window (Cache::add); true when the cache fails. */
export async function shouldRecordAuditEvent(limiter: LimiterStore, event: string, context: Record<string, unknown>, ip: string, now: number): Promise<boolean> {
  const window = auditDeduplicationWindow(event);
  if (window === null) return true;
  try {
    const tokenId = context.token_id ?? null;
    const fingerprint = await sha256Hex(
      JSON.stringify([
        event,
        // The token identifies the client, so a token used from many IPs gets one row.
        tokenId === null ? ip : null,
        context.reason ?? null,
        context.server_uuid ?? null,
        String(context.attempted_email ?? "")
          .trim()
          .toLowerCase(),
        tokenId,
        context.required_abilities ?? null,
      ]),
    );
    return await limiter.add(`audit-failure-dedup:${fingerprint}`, window, now);
  } catch {
    return true;
  }
}

/** auditLog() for the edge's lines; best effort, never changes the answer. */
export async function writeEdgeAuditLine(request: Request, env: Env, requestId: string, limiter: LimiterStore, now: number, ip: string, line: EdgeAuditLine): Promise<void> {
  try {
    if (!(await shouldRecordAuditEvent(limiter, line.event, line.context, ip, now))) return;
    if (line.orgId === null || line.userId === null) {
      const url = new URL(request.url);
      console.warn(JSON.stringify({ msg: "audit", event: line.event, level: "warning", ip, method: request.method, path: url.pathname.replace(/^\//, ""), request_id: requestId, ...line.context }));
      return;
    }
    if (!env.DEPLOY_CORE_WORKER) return;
    const res = await env.DEPLOY_CORE_WORKER.fetch(`https://deploy-core.internal/v1/internal/api-v1-audit/${line.orgId}`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-request-id": requestId, "x-actor-subject-id": line.userId, "x-actor-subject-type": "user" },
      body: JSON.stringify({ event: line.event, context: line.context }),
    });
    if (!res.ok) console.warn(JSON.stringify({ msg: "Audit event persistence failed", event: line.event }));
  } catch {
    // Audit failures must not interrupt the request; the context is not logged.
    console.warn(JSON.stringify({ msg: "Audit event persistence failed", event: line.event }));
  }
}
