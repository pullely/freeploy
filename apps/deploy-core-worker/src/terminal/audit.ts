// Derived from coollabsio/coolify@91b7e3e:app/Services/TerminalSessionService.php (redeem: auditLog('terminal.session.
// started'), end: auditLog('terminal.session.ended') with the reason and the duration, auditContext) (Apache-2.0),
// modified.
//
// DP-236: the terminal's audit log lines. Coolify writes `terminal.session.started` when a token is redeemed and
// `terminal.session.ended` when the terminal server reports the PTY's end, as the session's user, with the server, the
// container, the mode and "Terminal session started on {server} ({container or host})". Freeploy's audit sink is the
// organization's events.audit_entries (with its events.event_log row), which identity-worker and admin-worker write
// through @saas/db/events and the team's Audit Log page reads (events-worker); deploy-core-worker writes these two
// the same way. DP-254: with the browser's address and user agent (auditContext()'s actor_ip and actor_user_agent):
// Coolify keeps them with the token issue() makes on the Terminal page's request (client_ip(), userAgent()), because
// redeem and end are later requests of its terminal server; here api-edge forwards them on the page's request
// (x-actor-ip from CF-Connecting-IP, x-actor-user-agent cut to 200 characters), the grant and the live session keep
// them, and each line has the address as the event's actor_ip and the user agent in its payload (`userAgent`: the
// event log has no column for it).
import { createEventsRepository, type AppendEventWithAuditInput } from "@saas/db/events";
import { createSqlExecutor } from "@saas/db/hyperdrive";
import { hexToUuid } from "@saas/db/ids";
import type { Env } from "../env.js";
import type { LiveTerminal } from "./session-check.js";

/** Coolify's reasons for an end (terminal.session.end's `in:` rule). */
export type TerminalEndReason = "exited" | "disconnected" | "replaced" | "rejected" | "idle" | "max_duration" | "revoked";

export const TERMINAL_END_REASONS: readonly TerminalEndReason[] = ["exited", "disconnected", "replaced", "rejected", "idle", "max_duration", "revoked"];

export const terminalEndReasonOf = (v: unknown): TerminalEndReason | null => (TERMINAL_END_REASONS as readonly unknown[]).includes(v) ? (v as TerminalEndReason) : null;

/** One audit line: a session's start, or its end with the reason. */
export type TerminalAuditEntry = { action: "started"; live: LiveTerminal; at: number } | { action: "ended"; live: LiveTerminal; at: number; reason: TerminalEndReason };

/** auditContext(): "Terminal session {action} on {server name} ({container, else host})". */
export function terminalAuditDescription(action: "started" | "ended", live: LiveTerminal): string {
  return `Terminal session ${action} on ${live.serverName} (${live.container ?? "host"})`;
}

/** The event and its audit row (identity's and admin's shape: the bare org uuid, the actor, the server as subject). */
export function terminalAuditInput(entry: TerminalAuditEntry, requestId: string, genId: () => string = () => crypto.randomUUID()): AppendEventWithAuditInput {
  const { live } = entry;
  const payload: Record<string, unknown> = {
    resource: "server",
    serverUuid: live.serverUuid,
    serverName: live.serverName,
    container: live.container,
    mode: live.mode,
  };
  // DP-254: auditContext()'s actor_user_agent (the event log keeps the address as actor_ip).
  if (live.userAgent) payload.userAgent = live.userAgent;
  if (entry.action === "ended") {
    payload.reason = entry.reason;
    payload.durationSeconds = Math.max(0, Math.floor((entry.at - live.startedAt) / 1000));
  }
  const sessionUuid = live.sessionId ? hexToUuid(live.sessionId.slice(4)) : null;
  return {
    event: {
      id: genId(),
      type: `terminal.session.${entry.action}`,
      version: 1,
      source: "deploy-core-worker",
      occurredAt: new Date(entry.at),
      actorType: live.subjectType,
      actorId: live.subjectId,
      actorSessionId: sessionUuid,
      actorIp: live.clientIp ?? null,
      orgId: live.orgId,
      subjectKind: "server",
      subjectId: live.serverUuid,
      subjectName: live.serverName || null,
      requestId,
      payload,
    },
    audit: { id: genId(), category: "terminal", description: terminalAuditDescription(entry.action, live) },
  };
}

/** Writes audit lines; best effort: a line that cannot be written never ends or refuses a terminal. */
export type TerminalAudit = (entries: TerminalAuditEntry[], requestId: string) => Promise<void>;

export const terminalAuditOf =
  (env: Pick<Env, "PLATFORM_DB">): TerminalAudit =>
  async (entries, requestId) => {
    if (entries.length === 0 || !env.PLATFORM_DB) return;
    const executor = createSqlExecutor(env.PLATFORM_DB);
    try {
      const repo = createEventsRepository(executor);
      for (const entry of entries) await repo.appendEventWithAudit(terminalAuditInput(entry, requestId)).catch(() => undefined);
    } catch {
      // The terminal goes on without its audit line.
    } finally {
      await executor.dispose().catch(() => undefined);
    }
  };
